using System.Text;
using System.Text.Json;

namespace ControlTower.Sdk;

/// <summary>
/// Control-plane API client for systems of record: business outcome events and human-in-the-loop
/// time. Authenticate with an API client key (sk.&lt;client_id&gt;.&lt;secret&gt;); CT_API_URL and CT_API_KEY.
/// </summary>
public sealed class ControlPlane
{
    static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    readonly HttpClient _http;
    readonly string _key;
    public string Url { get; }

    public ControlPlane(string? url = null, string? apiKey = null, HttpClient? http = null)
    {
        Url = (url ?? Environment.GetEnvironmentVariable("CT_API_URL") ?? "").TrimEnd('/');
        _key = apiKey ?? Environment.GetEnvironmentVariable("CT_API_KEY") ?? "";
        if (Url.Length == 0 || _key.Length == 0) throw new ArgumentException("api url and key are required (CT_API_URL, CT_API_KEY)");
        _http = http ?? new HttpClient();
    }

    async Task PostAsync(string path, object body, CancellationToken ct)
    {
        using var req = new HttpRequestMessage(HttpMethod.Post, Url + path) { Content = new StringContent(JsonSerializer.Serialize(body, Json), Encoding.UTF8, "application/json") };
        req.Headers.TryAddWithoutValidation("authorization", "Bearer " + _key);
        using var res = await _http.SendAsync(req, ct).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) throw new GatewayException($"POST {path} failed with {(int)res.StatusCode}: {await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false)}", (int)res.StatusCode);
    }

    /// <summary>Sends business events (system, object, record_id, event_type, ts, fields).</summary>
    public async Task<int> SendEventsAsync(IEnumerable<IDictionary<string, object?>> events, CancellationToken ct = default)
    {
        var all = events.Select(e =>
        {
            var c = new Dictionary<string, object?>(e);
            c.TryAdd("ts", DateTimeOffset.UtcNow.ToString("o"));
            c.TryAdd("fields", new Dictionary<string, object?>());
            return c;
        }).ToList();
        for (var i = 0; i < all.Count; i += 5000)
            await PostAsync("/v1/events", new { events = all.Skip(i).Take(5000) }, ct).ConfigureAwait(false);
        return all.Count;
    }

    /// <summary>One outcome event tied to an agent run by its outcome reference.</summary>
    public Task OutcomeAsync(string system, string obj, string recordId, string eventType, string? outcomeRef = null, string? agentId = null,
        IDictionary<string, object?>? fields = null, CancellationToken ct = default)
    {
        var e = new Dictionary<string, object?> { ["system"] = system, ["object"] = obj, ["record_id"] = recordId, ["event_type"] = eventType, ["fields"] = fields ?? new Dictionary<string, object?>() };
        if (outcomeRef is not null) e["outcome_ref"] = outcomeRef;
        if (agentId is not null) e["agent_id"] = agentId;
        return SendEventsAsync(new[] { e }, ct);
    }

    /// <summary>Human-in-the-loop time: kind is approval, correction, takeover or review.</summary>
    public Task HitlAsync(string personId, string agentId, string kind, double minutes, CancellationToken ct = default) =>
        PostAsync("/v1/hitl-records", new { records = new[] { new Dictionary<string, object?> {
            ["person_id"] = personId, ["agent_id"] = agentId, ["kind"] = kind, ["minutes"] = minutes, ["occurred_at"] = DateTimeOffset.UtcNow.ToString("o"), ["source"] = "api" } } }, ct);
}
