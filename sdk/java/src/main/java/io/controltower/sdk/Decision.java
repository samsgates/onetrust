package io.controltower.sdk;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** The gateway's answer for one model call, tool call or output. */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class Decision {
    private static final Set<String> PROCEEDS = Set.of("allow", "redact", "transform", "route");

    @JsonProperty("decision_id") public String decisionId = "";
    @JsonProperty("decision") public String decision = "deny";
    @JsonProperty("reasons") public List<String> reasons = List.of();
    @JsonProperty("target_model") public String targetModel;
    @JsonProperty("redacted_content") public List<String> redactedContent;
    @JsonProperty("redact_entities") public List<String> redactEntities;
    @JsonProperty("approval") public Approval approval;
    @JsonProperty("retry_after_s") public Integer retryAfterS;
    @JsonProperty("bundle_revision") public Long bundleRevision;
    /** Multi-agent systems: the delegation the gateway checked; for phase delegate, the sub-agent's headers. */
    @JsonProperty("delegation") public DelegationInfo delegation;

    /** True when the call may proceed (possibly re-routed or with redacted content). */
    public boolean allowed() { return PROCEEDS.contains(decision); }

    Decision copyWith(String newDecision, List<String> newReasons) {
        return copyWith(newDecision, newReasons, approval);
    }

    Decision copyWith(String newDecision, List<String> newReasons, Approval newApproval) {
        Decision d = new Decision();
        d.decisionId = decisionId; d.decision = newDecision; d.reasons = newReasons == null ? List.of() : newReasons; d.targetModel = targetModel;
        d.redactedContent = redactedContent; d.redactEntities = redactEntities; d.approval = newApproval; d.retryAfterS = retryAfterS;
        d.bundleRevision = bundleRevision; d.delegation = delegation;
        return d;
    }

    static Decision allowBecause(String reason) {
        Decision d = new Decision();
        d.decision = "allow";
        d.reasons = List.of(reason);
        return d;
    }

    @Override public String toString() {
        return decision + (reasons == null || reasons.isEmpty() ? "" : ": " + String.join("; ", reasons));
    }

    /** An approval hold: the call waits for a person. */
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static final class Approval {
        @JsonProperty("required") public boolean required;
        @JsonProperty("request_id") public String requestId;
        @JsonProperty("status") public String status;
        @JsonProperty("route") public String route;
        @JsonProperty("timeout_s") public Integer timeoutS;
        @JsonProperty("on_timeout") public String onTimeout;

        Approval withStatus(String newStatus) {
            Approval a = new Approval();
            a.required = required; a.requestId = requestId; a.status = newStatus;
            a.route = route; a.timeoutS = timeoutS; a.onTimeout = onTimeout;
            return a;
        }
    }

    /** The delegation the gateway checked. */
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static final class DelegationInfo {
        @JsonProperty("parent_agent") public String parentAgent;
        @JsonProperty("root_agent") public String rootAgent;
        @JsonProperty("target_agent") public String targetAgent;
        @JsonProperty("depth") public int depth;
        @JsonProperty("declared") public boolean declared;
        @JsonProperty("headers") public Map<String, String> headers;
    }
}
