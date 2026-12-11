"""Client SDK for the AI agent control tower.

- ``Gateway``: ask the runtime gateway for a decision before a model call, tool call or
  output, wait for a human approval, and raise ``Blocked`` when the answer is no.
- ``ControlPlane``: push business outcome events and human-in-the-loop time records.
- ``telemetry``: OpenTelemetry helpers that tag spans with the agent id and outcome reference.

Brand-specific attribute names come from environment variables (``CT_BRAND_SLUG``), so the
SDK does not change when the product is renamed.
"""
from .gateway import Blocked, Decision, Gateway, ApprovalTimeout
from .control_plane import ControlPlane

__all__ = ["Gateway", "Decision", "Blocked", "ApprovalTimeout", "ControlPlane"]
__version__ = "1.0.0"
