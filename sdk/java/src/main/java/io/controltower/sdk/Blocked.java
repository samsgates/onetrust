package io.controltower.sdk;

/** The gateway denied or throttled the call, or a person rejected it. */
public class Blocked extends RuntimeException {
    private final transient Decision decision;

    public Blocked(Decision decision) {
        super(decision.decision + ": " + (decision.reasons == null || decision.reasons.isEmpty() ? "blocked by policy" : String.join("; ", decision.reasons)));
        this.decision = decision;
    }

    public Decision decision() { return decision; }
}
