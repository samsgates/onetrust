# @controltower/sdk (TypeScript)

```ts
import { Gateway, Blocked } from '@controltower/sdk';
const gw = new Gateway(); // CT_GATEWAY_URL, CT_AGENT_KEY
const updateIncident = gw.guardTool('servicenow.update_incident', doUpdate, { operation: 'write', resource: (inc) => ({ priority: inc.priority }) });
const d = await gw.check({ phase: 'model_call', model: 'gpt-4.1', content: [prompt] });
```
Outcome events: `new ControlPlane().sendEvents([...])` with an API client key (`CT_API_URL`, `CT_API_KEY`).
