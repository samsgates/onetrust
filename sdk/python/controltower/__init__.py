"""Client SDK for the AI agent control tower.

- ``Gateway``: ask the runtime gateway for a decision before a model call, tool call or
  output, wait for a human approval, and raise ``Blocked`` when the answer is no.
  Multi-agent systems: ``Gateway.delegate()`` asks before handing work to a sub-agent and
  returns a ``DelegationContext`` the sub-agent passes on with its own calls.
- ``ControlPlane``: push business outcome events and human-in-the-loop time records.
- ``telemetry``: OpenTelemetry helpers that tag spans with the agent id and outcome reference.

Brand-specific attribute names come from environment variables (``CT_BRAND_SLUG``), so the
SDK does not change when the product is renamed.
"""
from .gateway import Blocked, Decision, DelegationContext, Gateway, ApprovalTimeout
from .control_plane import ControlPlane

__all__ = ["Gateway", "Decision", "DelegationContext", "Blocked", "ApprovalTimeout", "ControlPlane"]
__version__ = "1.0.0"
