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
    static readonly string Slug = Environment.GetEnvironmentVariable("CT_BRAND_SLUG") ?? "onetrust";
    public static readonly string AgentIdAttribute = $"{Slug}.agent.id";
    public static readonly string OutcomeRefAttribute = Environment.GetEnvironmentVariable("CT_OUTCOME_REF_ATTRIBUTE") ?? $"{Slug}.outcome.ref";

    /// <summary>Runs fn inside a root span for one agent run.</summary>
    public static async Task<T> AgentRunAsync<T>(string name, string agentId, Func<Activity?, Task<T>> fn, string? outcomeRef = null)
    {
        using var activity = Source.StartActivity($"invoke_agent {name}", ActivityKind.Internal);
        activity?.SetTag("gen_ai.operation.name", "invoke_agent");
        activity?.SetTag("gen_ai.agent.name", name);
        activity?.SetTag("gen_ai.agent.id", agentId);
        activity?.SetTag(AgentIdAttribute, agentId);
        if (outcomeRef is not null) activity?.SetTag(OutcomeRefAttribute, outcomeRef);
        try
        {
            return await fn(activity).ConfigureAwait(false);
        }
        catch (Exception e)
        {
            activity?.SetStatus(ActivityStatusCode.Error, e.Message);
            activity?.AddEvent(new ActivityEvent("exception", tags: new ActivityTagsCollection { ["exception.type"] = e.GetType().FullName, ["exception.message"] = e.Message }));
            throw;
        }
    }

    /// <summary>Tags the current span with the business record the run produced.</summary>
    public static void SetOutcome(string reference) => Activity.Current?.SetTag(OutcomeRefAttribute, reference);
}
