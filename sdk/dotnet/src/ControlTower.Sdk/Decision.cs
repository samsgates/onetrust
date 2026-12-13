using System.Text.Json.Serialization;

namespace ControlTower.Sdk;

/// <summary>The gateway's answer for one model call, tool call or output.</summary>
public sealed record Decision
{
    static readonly HashSet<string> Proceeds = new() { "allow", "redact", "transform", "route" };

    [JsonPropertyName("decision_id")] public string DecisionId { get; init; } = "";
    [JsonPropertyName("decision")] public string Result { get; init; } = "deny";
    [JsonPropertyName("reasons")] public List<string> Reasons { get; init; } = new();
    [JsonPropertyName("target_model")] public string? TargetModel { get; init; }
    [JsonPropertyName("redacted_content")] public List<string>? RedactedContent { get; init; }
    [JsonPropertyName("redact_entities")] public List<string>? RedactEntities { get; init; }
    [JsonPropertyName("approval")] public ApprovalInfo? Approval { get; init; }
    [JsonPropertyName("retry_after_s")] public int? RetryAfterS { get; init; }
    [JsonPropertyName("bundle_revision")] public long? BundleRevision { get; init; }
    /// <summary>Multi-agent systems: the delegation the gateway checked; for phase delegate, the sub-agent's headers.</summary>
    [JsonPropertyName("delegation")] public DelegationInfo? Delegation { get; init; }

    /// <summary>True when the call may proceed (possibly re-routed or with redacted content).</summary>
    [JsonIgnore] public bool Allowed => Proceeds.Contains(Result);

    public override string ToString() => Reasons is null || Reasons.Count == 0 ? Result : $"{Result}: {string.Join("; ", Reasons)}";

    /// <summary>The delegation the gateway checked.</summary>
    public sealed record DelegationInfo
    {
        [JsonPropertyName("parent_agent")] public string? ParentAgent { get; init; }
        [JsonPropertyName("root_agent")] public string? RootAgent { get; init; }
        [JsonPropertyName("target_agent")] public string? TargetAgent { get; init; }
        [JsonPropertyName("depth")] public int Depth { get; init; }
        [JsonPropertyName("declared")] public bool Declared { get; init; }
        [JsonPropertyName("headers")] public Dictionary<string, string>? Headers { get; init; }
    }

    /// <summary>An approval hold: the call waits for a person.</summary>
    public sealed record ApprovalInfo
    {
        [JsonPropertyName("required")] public bool Required { get; init; }
        [JsonPropertyName("request_id")] public string? RequestId { get; init; }
        [JsonPropertyName("status")] public string? Status { get; init; }
        [JsonPropertyName("route")] public string? Route { get; init; }
        [JsonPropertyName("timeout_s")] public int? TimeoutS { get; init; }
        [JsonPropertyName("on_timeout")] public string? OnTimeout { get; init; }
    }
}

/// <summary>What to ask the gateway about.</summary>
public sealed record DecideRequest
{
    public required string Phase { get; init; }
    public string? Tool { get; init; }
    /// <summary>read or write; the gateway infers it from the tool name when omitted.</summary>
    public string? Operation { get; init; }
    public string? Model { get; init; }
    /// <summary>Text the detectors scan (PII, secrets, prompt injection). It is not stored.</summary>
    public IReadOnlyList<string>? Content { get; init; }
    public IReadOnlyDictionary<string, object?>? Resource { get; init; }
    public string? TraceId { get; init; }
    public IReadOnlyDictionary<string, object?>? Context { get; init; }
    /// <summary>Phase delegate: the sub-agent (id or slug) about to receive work.</summary>
    public string? TargetAgent { get; init; }
    /// <summary>The registered MCP server (slug) the tool belongs to; checked against the MCP registry.</summary>
    public string? McpServer { get; init; }

    public static DecideRequest ModelCall(string model, params string[] content) => new() { Phase = "model_call", Model = model, Content = content.Length > 0 ? content : null };
    public static DecideRequest ToolCall(string tool, string? operation = null, IReadOnlyDictionary<string, object?>? resource = null) => new() { Phase = "tool_call", Tool = tool, Operation = operation, Resource = resource };
    public static DecideRequest Output(params string[] content) => new() { Phase = "output", Content = content };
    /// <summary>A call to one tool of a registered MCP server.</summary>
    public static DecideRequest McpToolCall(string server, string tool, string? operation = null, IReadOnlyDictionary<string, object?>? arguments = null) =>
        string.IsNullOrWhiteSpace(server) || string.IsNullOrWhiteSpace(tool)
            ? throw new ArgumentException("an MCP tool call needs a server and a tool")
            : new() { Phase = "tool_call", Tool = $"{server}.{tool}", McpServer = server, Operation = operation, Resource = arguments };
    public static DecideRequest Delegate(string targetAgent) => string.IsNullOrWhiteSpace(targetAgent)
        ? throw new ArgumentException("phase delegate needs a target agent") : new() { Phase = "delegate", TargetAgent = targetAgent };

    internal Dictionary<string, object?> ToJson()
    {
        var action = new Dictionary<string, object?>();
        if (Tool is not null) action["tool"] = Tool;
        if (Operation is not null) action["operation"] = Operation;
        var body = new Dictionary<string, object?> { ["phase"] = Phase, ["action"] = action };
        if (Model is not null) body["model"] = Model;
        if (Content is not null) body["content"] = Content;
        if (Resource is not null) body["resource"] = Resource;
        if (TraceId is not null) body["trace_id"] = TraceId;
        if (Context is not null) body["context"] = Context;
        if (TargetAgent is not null) body["target_agent"] = TargetAgent;
        if (McpServer is not null) body["mcp_server"] = McpServer;
        return body;
    }
}

/// <summary>The gateway denied or throttled the call, or a person rejected it.</summary>
public class BlockedException : Exception
{
    public Decision Decision { get; }
    public BlockedException(Decision d) : base($"{d.Result}: {(d.Reasons is null || d.Reasons.Count == 0 ? "blocked by policy" : string.Join("; ", d.Reasons))}") => Decision = d;
}

/// <summary>Nobody approved a held call in time and the policy denies on timeout.</summary>
public sealed class ApprovalTimeoutException : BlockedException
{
    public ApprovalTimeoutException(Decision d) : base(d) { }
}

/// <summary>The gateway or control plane could not be reached or answered with an error.</summary>
public sealed class GatewayException : Exception
{
    /// <summary>HTTP status, or 0 when unreachable.</summary>
    public int Status { get; }
    public GatewayException(string message, int status, Exception? inner = null) : base(message, inner) => Status = status;
}
