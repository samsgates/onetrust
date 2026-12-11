package io.controltower.sdk;

/** The gateway or control plane could not be reached or answered with an error. */
public class GatewayException extends RuntimeException {
    private final int status;

    public GatewayException(String message, int status, Throwable cause) { super(message, cause); this.status = status; }

    /** HTTP status, or 0 when the service was unreachable. */
    public int status() { return status; }
}
