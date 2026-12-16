# Intake and approvals in Teams, Slack and ServiceNow

People can request a new AI agent and decide reviews from the tools they already use. Every
request lands in the same intake queue as a console request, with the same triage, lanes, review
tasks, separation of duties, business unit scoping and audit trail. Chat decisions run as the
linked console user, so a person can only approve in chat what they could approve in the console.

Set up each app under **Admin, Chat intake**. The console shows the endpoint URLs to paste into
each platform. Secrets are stored as references (`vault://`, `env://`, `file://` and so on),
never as values.

Endpoints have the form `https://<api>/v1/chat/hooks/<tenant id>/<app id>/...`. The ids only
route the call; the app's secret or token authenticates it.

## Slack

1. Create a Slack app. Add a slash command (for example `/agents`) pointing to the **Slash
   command** URL, and turn on Interactivity with the **Interactivity** URL.
2. Bot token scopes: `commands`, `chat:write`, `users:read`, `users:read.email`.
3. In the console add a Slack app with the signing secret reference, the bot token reference and,
   optionally, the workspace id (`T...`).
4. In the channel where approvals should go, invite the app and send `/agents subscribe` (tenant
   admin or governance lead), or set the channel id in the console.

Commands: `request` (opens the form), `request <name> | <what it does>`, `status INT-42`,
`approvals`, `link <code>`, `help`. Without a bot token only the quick text request works, and no
cards or status updates are posted.

## Microsoft Teams

1. Register an Azure Bot. Set its messaging endpoint to the **Messaging endpoint** URL and turn on
   the Teams channel. Package a Teams app manifest for the bot (personal and team scopes).
2. In the console add a Teams app with the bot Microsoft App id and the app password reference.
   Optionally set the Entra tenant id to accept only your tenant.
3. Add the bot to the team channel for approvals. It remembers the first channel it is added to;
   send `subscribe` in another channel to move it.

Inbound activities are verified as Bot Framework tokens. Approve and reject use Adaptive Card
Universal Actions (`Action.Execute`); rejecting needs a reason in the card's comment box.

## ServiceNow

The catalog item and approvals stay in ServiceNow; this platform does the review.

- **Intake**: a catalog item "Request an AI agent" whose flow posts to the **Intake** URL:
  `{ sys_id, number, table, requested_by_email, title, description, category, data_classes,
  autonomy_level, external_actions, user_population, answers }`. Posting the same `sys_id` again
  returns the same request.
- **Decisions**: a business rule on `sysapproval_approver` posts to the **Decision** URL:
  `{ sys_id | item, approver_email, decision: "approved" | "rejected", review_kind?, comment?,
  approval_sys_id? }`. Without `review_kind`, every open review the approver may decide is decided.
- **Status**: post `{ sys_id }` or `{ item: "INT-42" }` to the **Status** URL.
- **Write-back**: with an integration user reference (`user:password` or a bearer token), status
  changes are added to the record's work notes, and to a `u_` field if `state_field` is set.

Sign each call: header `x-timestamp` (Unix seconds) and `x-signature` = hex HMAC-SHA256 of
`<x-timestamp>.<raw body>` with the shared secret. Calls older than 5 minutes are refused.

## Linking people

Slack and Teams users are matched to console users by email the first time they use the app.
Anyone else opens **Intake, Connect chat account** in the console, gets a one-time code, and sends
`link <code>` to the app. ServiceNow requesters and approvers are matched by email on every call;
a requester without a console account is recorded by email.
