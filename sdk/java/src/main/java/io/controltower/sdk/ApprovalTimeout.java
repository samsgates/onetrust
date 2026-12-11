package io.controltower.sdk;

/** Nobody approved a held call in time and the policy denies on timeout. */
public class ApprovalTimeout extends Blocked {
    public ApprovalTimeout(Decision decision) { super(decision); }
}
