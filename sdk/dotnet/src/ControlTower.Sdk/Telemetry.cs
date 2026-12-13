using System.Diagnostics;

namespace ControlTower.Sdk;

/// <summary>
/// OpenTelemetry helpers on System.Diagnostics.Activity (exported by the OpenTelemetry .NET SDK when
/// it listens to the "ControlTower" source). Spans follow the GenAI semantic conventions and carry
/// the agent id and the outcome reference; names come from CT_BRAND_SLUG and CT_OUTCOME_REF_ATTRIBUTE.
/// </summary>
public static class Telemetry
{
    public const string SourceName = "ControlTower";
    public static readonly ActivitySource Source = new(SourceName, "1.0.0");
    static readonly string RawSlug = Environment.GetEnvironmentVariable("CT_BRAND_SLUG") ?? "onetrust";
    static readonly string Slug = string.IsNullOrWhiteSpace(RawSlug) ? "onetrust" : RawSlug.Trim();
    public static readonly string AgentIdAttribute = $"{Slug}.agent.id";
    public static readonly string ParentAgentAttribute = $"{Slug}.agent.parent.id";
    static readonly string RawOutcomeAttr = Environment.GetEnvironmentVariable("CT_OUTCOME_REF_ATTRIBUTE") ?? $"{Slug}.outcome.ref";
    public static readonly string OutcomeRefAttribute = string.IsNullOrWhiteSpace(RawOutcomeAttr) ? $"{Slug}.outcome.ref" : RawOutcomeAttr.Trim();

    /// <summary>Runs fn inside a root span for one agent run.</summary>
    public static async Task<T> AgentRunAsync<T>(string name, string agentId, Func<Activity?, Task<T>> fn, string? outcomeRef = null, string? parentAgentId = null)
    {
        using var activity = Source.StartActivity($"invoke_agent {name}", ActivityKind.Internal);
        activity?.SetTag("gen_ai.operation.name", "invoke_agent");
        activity?.SetTag("gen_ai.agent.name", name);
        activity?.SetTag("gen_ai.agent.id", agentId);
        activity?.SetTag(AgentIdAttribute, agentId);
        if (!string.IsNullOrWhiteSpace(parentAgentId)) activity?.SetTag(ParentAgentAttribute, parentAgentId);
        if (outcomeRef is not null) activity?.SetTag(OutcomeRefAttribute, outcomeRef);
        try
        {
            return await fn(activity).ConfigureAwait(false);
        }
        catch (Exception e)
        {
            activity?.SetStatus(ActivityStatusCode.Error, e.Message);
            activity?.AddEvent(new ActivityEvent("exception", tags: new ActivityTagsCollection
            {
                ["exception.type"] = e.GetType().FullName,
                ["exception.message"] = e.Message,
                ["exception.stacktrace"] = e.StackTrace ?? ""
            }));
            throw;
        }
    }

    /// <summary>Runs fn inside a sub-agent span attributed to its delegating orchestrator.</summary>
    public static Task<T> SubAgentRunAsync<T>(string name, string agentId, Delegation? delegation, Func<Activity?, Task<T>> fn, string? outcomeRef = null) =>
        AgentRunAsync(name, agentId, fn, outcomeRef, delegation?.ParentAgent);

    /// <summary>Tags the current span with the business record the run produced.</summary>
    public static void SetOutcome(string reference) => Activity.Current?.SetTag(OutcomeRefAttribute, reference);
}
