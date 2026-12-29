---
name: dispatch
description: Route support tickets for our service desk using the team's routing policy. Use for tickets with a topic and priority.
---

# Route a ticket

Read `references/routes.json` relative to this file. It is the source of truth for queue IDs.

1. Trim and lowercase the topic and priority.
2. Priority overrides topic. Look up the priority first, then the topic.
3. For unknown topics, use the default queue. Do not invent a new queue.
4. Return only the queue ID when asked for a queue.
