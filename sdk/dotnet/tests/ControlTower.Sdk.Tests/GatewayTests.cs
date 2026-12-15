using System.Diagnostics;
using System.Net;
using System.Text;
using ControlTower.Sdk;
using Xunit;

namespace ControlTower.Sdk.Tests;

/// <summary>Answers requests from a queue and records what was sent.</summary>
sealed class FakeHandler : HttpMessageHandler
{
    public readonly List<(string Path, string Body, HttpRequestMessage Req)> Seen = new();
    public readonly Queue<(int Code, string Body)> Decide = new();
    public readonly Queue<string> Holds = new();
    public bool Unreachable;

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        if (Unreachable) throw new HttpRequestException("connection refused");
        var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(ct);
        var path = request.RequestUri!.AbsolutePath;
        Seen.Add((path, body, request));
        (int code, string json) = path switch
        {
            "/v1/decide" => Decide.Count > 0 ? Decide.Dequeue() : (200, """{"decision":"allow","decision_id":"d0","reasons":[]}"""),
            var p when p.StartsWith("/v1/holds/") => (200, $$"""{"status":"{{(Holds.Count > 0 ? Holds.Dequeue() : "pending")}}"}"""),
            "/v1/events" or "/v1/hitl-records" => (202, """{"accepted":1}"""),
            "/v1/feedback" => (201, """{"annotation_id":"a1","score":1}"""),
            _ => (404, "{}")
        };
        return new HttpResponseMessage((HttpStatusCode)code) { Content = new StringContent(json, Encoding.UTF8, "application/json") };
    }
}

public class GatewayTests
{
    static (Gateway, FakeHandler) Make(bool failOpen = false)
    {
        var h = new FakeHandler();
        var gw = new Gateway(new GatewayOptions { Url = "https://gw.example.com/", AgentKey = "ak_x.secret", FailOpen = failOpen, ApprovalPoll = TimeSpan.Zero }, new HttpClient(h));
        return (gw, h);
    }

    [Fact]
    public async Task SendsDecisionRequestWithAgentKey()
    {
        var (gw, h) = Make();
        var d = await gw.DecideAsync(DecideRequest.ToolCall("servicenow.incident.update", "write", new Dictionary<string, object?> { ["priority"] = 1 }));
        Assert.True(d.Allowed);
        var (path, body, req) = h.Seen[0];
        Assert.Equal("/v1/decide", path);
        Assert.Contains("\"phase\":\"tool_call\"", body);
        Assert.Contains("\"action\":{\"tool\":\"servicenow.incident.update\",\"operation\":\"write\"}", body);
        Assert.Contains("\"resource\":{\"priority\":1}", body);
        Assert.Equal("ak_x.secret", req.Headers.GetValues("x-agent-key").Single());
    }

    [Fact]
    public async Task ChecksMcpToolCallsAgainstTheRegistry()
    {
        var (gw, h) = Make();
        h.Decide.Enqueue((200, """{"decision":"deny","decision_id":"d1","reasons":["MCP tool not approved"]}"""));
        Assert.Equal("https://gw.example.com/mcp/github%20tools", gw.McpUrl("github tools"));
        await Assert.ThrowsAsync<BlockedException>(() => gw.CheckMcpToolAsync("github", "create_issue", new Dictionary<string, object?> { ["repo"] = "a/b" }, "write"));
        var body = h.Seen[0].Body;
        Assert.Contains("\"action\":{\"tool\":\"github.create_issue\",\"operation\":\"write\"}", body);
        Assert.Contains("\"mcp_server\":\"github\"", body);
        Assert.Throws<ArgumentException>(() => DecideRequest.McpToolCall("", "x"));
    }

    [Fact]
    public async Task CheckThrowsOnDeny()
    {
        var (gw, h) = Make();
        h.Decide.Enqueue((200, """{"decision":"deny","reasons":["The tool is not declared"]}"""));
        var e = await Assert.ThrowsAsync<BlockedException>(() => gw.CheckAsync(DecideRequest.ToolCall("x.delete")));
        Assert.Equal("deny", e.Decision.Result);
        Assert.Contains("not declared", e.Message);
    }

    [Fact]
    public async Task CheckWaitsForApproval()
    {
        var (gw, h) = Make();
        h.Decide.Enqueue((200, """{"decision":"require_approval","decision_id":"d2","approval":{"required":true,"request_id":"req-9","timeout_s":60}}"""));
        h.Holds.Enqueue("pending");
        h.Holds.Enqueue("approved");
        var d = await gw.CheckAsync(DecideRequest.ToolCall("servicenow.incident.update"));
        Assert.Equal("allow", d.Result);
        Assert.Equal("approved", d.Approval!.Status);
        Assert.Contains(h.Seen, s => s.Path == "/v1/holds/req-9");
    }

    [Fact]
    public async Task RejectedApprovalAndTimeout()
    {
        var (gw, h) = Make();
        h.Decide.Enqueue((200, """{"decision":"require_approval","approval":{"request_id":"r","timeout_s":60}}"""));
        h.Holds.Enqueue("rejected");
        await Assert.ThrowsAsync<BlockedException>(() => gw.CheckAsync(DecideRequest.ToolCall("t")));
        var held = new Decision { Result = "require_approval", Approval = new Decision.ApprovalInfo { RequestId = "r", OnTimeout = "deny" } };
        await Assert.ThrowsAsync<ApprovalTimeoutException>(() => gw.WaitForApprovalAsync(held, TimeSpan.FromMilliseconds(20)));
        var allowOnTimeout = held with { Approval = held.Approval! with { OnTimeout = "allow" } };
        Assert.Equal("allow", (await gw.WaitForApprovalAsync(allowOnTimeout, TimeSpan.FromMilliseconds(20))).Result);
    }

    [Fact]
    public async Task GuardToolChecksFirst()
    {
        var (gw, h) = Make();
        h.Decide.Enqueue((200, """{"decision":"deny","reasons":["no"]}"""));
        var ran = new List<int>();
        var tool = gw.GuardTool<int, string>("jira.issue.create", p => { ran.Add(p); return Task.FromResult("ok"); }, "write", p => new Dictionary<string, object?> { ["priority"] = p });
        await Assert.ThrowsAsync<BlockedException>(() => tool(1));
        Assert.Empty(ran);
        Assert.Equal("ok", await tool(2));
        Assert.Equal(new[] { 2 }, ran);
    }

    [Fact]
    public async Task FailOpenOnlyWhenUnreachable()
    {
        var (open, h) = Make(failOpen: true);
        h.Unreachable = true;
        Assert.Equal("allow", (await open.DecideAsync(DecideRequest.ModelCall("gpt-4.1"))).Result);
        var (closed, h2) = Make();
        h2.Unreachable = true;
        await Assert.ThrowsAsync<GatewayException>(() => closed.DecideAsync(DecideRequest.ModelCall("gpt-4.1")));
        h.Unreachable = false;
        h.Decide.Enqueue((200, """{"decision":"deny","reasons":[]}"""));
        await Assert.ThrowsAsync<BlockedException>(() => open.CheckAsync(DecideRequest.ModelCall("m")));
    }

    [Fact]
    public async Task ControlPlaneSendsEventsAndHitl()
    {
        var h = new FakeHandler();
        var cp = new ControlPlane("https://api.example.com", "sk.c.s", new HttpClient(h));
        await cp.OutcomeAsync("servicenow", "incident", "INC1", "resolved", outcomeRef: "run-1");
        await cp.HitlAsync("p1", "a1", "review", 2.5);
        Assert.Equal("/v1/events", h.Seen[0].Path);
        Assert.Contains("\"outcome_ref\":\"run-1\"", h.Seen[0].Body);
        Assert.Equal("/v1/hitl-records", h.Seen[1].Path);
        Assert.Equal("Bearer sk.c.s", h.Seen[0].Req.Headers.GetValues("authorization").Single());
    }

    [Fact]
    public async Task ControlPlaneSendsFeedback()
    {
        var h = new FakeHandler();
        var cp = new ControlPlane("https://api.example.com", "sk.c.s", new HttpClient(h));
        var r = await cp.FeedbackAsync(traceId: new string('a', 32), positive: true, userId: "u-1");
        Assert.Equal(1, r.GetProperty("score").GetInt32());
        Assert.Equal("/v1/feedback", h.Seen[0].Path);
        Assert.Contains("\"label\":\"thumbs_up\"", h.Seen[0].Body);
        Assert.Contains("\"user_id\":\"u-1\"", h.Seen[0].Body);
        await Assert.ThrowsAsync<ArgumentException>(() => cp.FeedbackAsync(positive: false));
    }

    [Fact]
    public async Task AgentRunTagsTheSpan()
    {
        var stopped = new List<Activity>();
        using var listener = new ActivityListener
        {
            ShouldListenTo = s => s.Name == Telemetry.SourceName,
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllDataAndRecorded,
            ActivityStopped = a => stopped.Add(a)
        };
        ActivitySource.AddActivityListener(listener);
        var r = await Telemetry.AgentRunAsync("access-bot", "agent-1", _ => { Telemetry.SetOutcome("INC42"); return Task.FromResult(7); });
        Assert.Equal(7, r);
        var a = Assert.Single(stopped);
        Assert.Equal("invoke_agent access-bot", a.DisplayName);
        Assert.Equal("agent-1", a.GetTagItem(Telemetry.AgentIdAttribute));
        Assert.Equal("INC42", a.GetTagItem(Telemetry.OutcomeRefAttribute));
    }

    [Fact]
    public async Task DelegatesAndSubAgentCarriesTheContext()
    {
        var (gw, h) = Make();
        h.Decide.Enqueue((200, """{"decision":"allow","reasons":[],"delegation":{"parent_agent":"orch","root_agent":"orch","target_agent":"researcher","depth":1,"declared":true,"headers":{"x-agent-parent":"orch","x-agent-root":"orch","x-agent-delegation-depth":"1","x-agent-delegation-chain":"orch"}}}"""));
        var ctx = await gw.DelegateAsync("researcher", "run-1");
        Assert.Contains("\"phase\":\"delegate\"", h.Seen[0].Body);
        Assert.Contains("\"target_agent\":\"researcher\"", h.Seen[0].Body);
        Assert.Equal("orch", ctx.ParentAgent);
        var sub = gw.ForSubAgent("ak_sub.secret", ctx);
        await sub.DecideAsync(DecideRequest.ModelCall("gpt-4.1"));
        Assert.Equal("ak_sub.secret", h.Seen[1].Req.Headers.GetValues("x-agent-key").Single());
        Assert.Equal("orch", h.Seen[1].Req.Headers.GetValues("x-agent-parent").Single());
        Assert.Equal("1", h.Seen[1].Req.Headers.GetValues("x-agent-delegation-depth").Single());
        h.Decide.Enqueue((200, """{"decision":"deny","reasons":["delegation_depth_exceeded"]}"""));
        await Assert.ThrowsAsync<BlockedException>(() => gw.DelegateAsync("deep"));
        Assert.Null(Delegation.FromHeaders(new Dictionary<string, string>()));
        Assert.Equal("b", Delegation.FromHeaders(new Dictionary<string, string> { ["X-Agent-Delegation-Chain"] = "a,b" })!.ParentAgent);
    }

    [Fact]
    public void RequiresUrlAndKey() => Assert.Throws<ArgumentException>(() => new Gateway(new GatewayOptions { Url = "", AgentKey = "" }));
}
