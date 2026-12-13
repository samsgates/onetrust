namespace ControlTower.Sdk;

/// <summary>
/// Who delegated the current work to this agent (multi-agent systems). An orchestrator gets one per
/// sub-agent from <see cref="Gateway.DelegateAsync"/>; a sub-agent service reads it from the incoming
/// request with <see cref="FromHeaders(Func{string, string?})"/> and passes it on, so its calls are
/// checked against the orchestrator's limits and billed to the orchestrator.
/// </summary>
public sealed record Delegation(string ParentAgent, string? RootAgent, int Depth, IReadOnlyList<string> Chain)
{
    public const string ParentHeader = "x-agent-parent";
    public const string RootHeader = "x-agent-root";
    public const string DepthHeader = "x-agent-delegation-depth";
    public const string ChainHeader = "x-agent-delegation-chain";

    /// <summary>Headers to send with gateway calls made on behalf of the parent agent.</summary>
    public IReadOnlyDictionary<string, string> Headers()
    {
        var h = new Dictionary<string, string> { [ParentHeader] = ParentAgent, [DepthHeader] = Depth.ToString() };
        if (!string.IsNullOrEmpty(RootAgent)) h[RootHeader] = RootAgent;
        if (Chain.Count > 0) h[ChainHeader] = string.Join(",", Chain);
        return h;
    }

    /// <summary>Reads the delegation headers of an incoming request; null when the call is not delegated.</summary>
    public static Delegation? FromHeaders(Func<string, string?> get)
    {
        var chain = (get(ChainHeader) ?? "").Split(',').Select(c => c.Trim()).Where(c => c.Length > 0).ToList();
        var parent = (get(ParentHeader) ?? "").Trim();
        if (parent.Length == 0) parent = chain.LastOrDefault() ?? "";
        if (parent.Length == 0) return null;
        var depth = int.TryParse(get(DepthHeader)?.Trim(), out var d) && d > 0 && d < 256 ? d : Math.Max(chain.Count, 1);
        var root = get(RootHeader);
        return new Delegation(parent, string.IsNullOrWhiteSpace(root) ? null : root.Trim(), depth, chain);
    }

    /// <summary>Reads the delegation headers from a dictionary (case-insensitive names).</summary>
    public static Delegation? FromHeaders(IReadOnlyDictionary<string, string> headers) =>
        FromHeaders(k => headers.FirstOrDefault(e => string.Equals(e.Key, k, StringComparison.OrdinalIgnoreCase)).Value);
}
