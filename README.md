# WhatsApp Lead Agent for a Real Estate Agency

![Simulator: chat on the left, lead record and CRM rows filling in on the right](docs/simulator.png)

The website this agent pairs with: https://github.com/devSmarak972/realestate-demo-site


A WhatsApp assistant that answers new property leads, asks the qualifying questions, saves each lead to a Google Sheet, books a viewing in Google Calendar, sends a reminder, and hands the chat to a person when it should.

It comes in two parts:

- `n8n/lead-agent.workflow.json` is the production version. Import it into n8n and connect it to the WhatsApp Cloud API, Google Sheets, Google Calendar and any OpenAI-compatible model.
- `simulator/` is a small browser app that looks like a WhatsApp chat and runs the same conversation flow on your laptop. It needs no Meta account, no Google account and no API key.

The business in the demo, "Harbor & Key Properties" in Dubai, is fictional. Any resemblance to a real agency is accidental.

## What it does for a business owner

- Every WhatsApp lead gets an answer within seconds, at any hour.
- Each lead is asked the same five questions: buy or rent, area, budget, timeline and name.
- Answers go straight into one Google Sheet, one row per phone number, with a status.
- Qualified leads are offered three free viewing times from your calendar and can book one by replying 1, 2 or 3.
- The booking appears in your calendar with the lead's details, and the lead gets a reminder the day before.
- When a customer asks for a person, gets upset, or the model cannot tell what they mean, the assistant stops, marks the lead as "handover" and messages your sales team.
- Your team spends time on viewings and calls, not on asking for budgets.

## Try the simulator

Needs Node.js 20.12 or newer. There are no packages to install.

```bash
npm start
```

Open http://localhost:3000. Chat on the left, live lead record and CRM sheet on the right. "Play demo" types a full conversation for you. "New customer" starts a fresh chat with a new phone number so you can see several rows in the sheet.

By default the simulator uses a rule-based agent that works offline. To use a real model, copy `.env.example` to `.env` and set `OPENAI_API_KEY`. `OPENAI_BASE_URL` and `OPENAI_MODEL` let you point it at any OpenAI-compatible provider. The model only reads the customer's message and pulls out the fields. The replies, slot offers and bookings come from code, so the flow is the same in both modes. If the model call fails, that message falls back to the rules.

Run the tests:

```bash
npm test
```

A recording script for a 90 second demo is in [docs/demo-script.md](docs/demo-script.md).

## Architecture

```mermaid
flowchart LR
  C[Customer on WhatsApp] -->|message| WA[WhatsApp Cloud API]
  WA -->|webhook| T[n8n WhatsApp Trigger]
  S[Simulator or curl] -->|POST /webhook/harbor-key-lead| W[n8n Webhook]
  T --> N[Normalize message]
  W --> N
  N --> F[Find lead in Google Sheets]
  F --> L[LLM: extract fields]
  L --> D{Decide action}
  D -->|missing field| Q[Ask next question]
  D -->|all fields known| G[Google Calendar: find free slots]
  D -->|slot chosen| B[Google Calendar: create event]
  D -->|asks for a person or model unsure| H[Mark handover and alert sales team]
  B --> R[Wait until day before, send reminder template]
  Q --> O[Reply]
  G --> O
  B --> O
  H --> O
  O -->|simulator| RW[Respond to webhook]
  O -->|WhatsApp| WS[Send WhatsApp message]
  L -. error .-> H
  F -. error .-> H
  G -. error .-> H
  B -. error .-> H
  WS -. error .-> E[Errors sheet]
```

The simulator follows the same flow inside one module, `simulator/agent.js`, with an in-memory "sheet" instead of Google Sheets and generated slots instead of Google Calendar.

### Error handling in the workflow

- Every Google, LLM and WhatsApp node retries 3 times with a 2 second wait.
- If the LLM call or the first Sheets lookup still fails, the lead is handed to a person instead of getting no answer.
- If the calendar lookup or booking fails, the lead is handed to a person.
- Saving to Sheets continues on error so the customer still gets a reply. The failure shows in the n8n execution log.
- A failed WhatsApp send or reminder is written to an `Errors` tab in the same sheet.

## Import into n8n and connect WhatsApp

1. In n8n, go to Workflows, then Import from File, and pick `n8n/lead-agent.workflow.json`.
2. Create a Google Sheet with a tab called `Leads` and these columns in row 1: `phone, name, intent, area, budget, timeline, stage, offered_slots, viewing, calendar_event_id, handover_reason, last_message, updated_at`. Add a second tab called `Errors` with `time, phone, step, error`.
3. Replace these placeholders in the nodes:
   - `YOUR_GOOGLE_SHEET_ID` in every Google Sheets node (the long ID in the sheet URL).
   - `YOUR_CALENDAR_ID@group.calendar.google.com` in the two Google Calendar nodes.
   - `YOUR_PHONE_NUMBER_ID` in the WhatsApp nodes (from Meta's WhatsApp API setup page).
   - `YOUR_SALES_TEAM_NUMBER` in "Alert Sales Team".
4. Create credentials in n8n and select them on each node: Google Sheets OAuth2, Google Calendar OAuth2, WhatsApp API (access token and business account ID), WhatsApp OAuth for the trigger (app ID and secret), and a Header Auth credential for the model with name `Authorization` and value `Bearer <your key>`.
5. Set `OPENAI_BASE_URL` and `OPENAI_MODEL` as n8n environment variables if you are not using the defaults.
6. Meta setup: create an app at developers.facebook.com, add the WhatsApp product, add and verify your business phone number, and generate a permanent access token from a system user. When you activate the workflow, the WhatsApp Trigger registers its webhook with Meta. Your n8n instance must be reachable over HTTPS.
7. Create and get approval for a message template called `viewing_reminder` in WhatsApp Manager with two body variables: name and viewing time. Reminders go out more than 24 hours after the customer's last message, and Meta only allows templates outside that window.
8. Test with the webhook before going live:

```bash
curl -X POST https://your-n8n-host/webhook-test/harbor-key-lead \
  -H 'content-type: application/json' \
  -d '{"phone":"971501234567","text":"Hi, I want to rent in Dubai Marina"}'
```

## Costs to expect

No prices are listed here because they change and depend on your country and volume. Check each provider's current pricing page.

- Meta WhatsApp Cloud API: Meta charges per message or per conversation depending on the current pricing model, with different rates by category (service, utility, marketing) and by the customer's country. Replies inside 24 hours of a customer message are usually the cheapest category. The reminder template counts as a utility message.
- LLM: you pay per token. Each customer message is one short call, so a full qualification is a handful of small calls. A small model is enough for field extraction.
- Hosting: n8n Cloud is a monthly plan priced by executions. Self-hosting n8n on a small VPS is a fixed monthly server cost plus your time to maintain it.
- Google Sheets and Calendar: free within normal Google Workspace or personal account limits.

## Limits

- The real WhatsApp, Google Sheets and Google Calendar connections have not been run end to end in this repository. The workflow JSON is checked for structure by the tests, and the conversation logic is tested in the simulator.
- Only text messages and button replies are read. Voice notes, images and locations are treated as empty and get a "did not catch that" style reply or a handover.
- English only. Arabic messages will usually lead to a handover in rule mode. A model handles them better but the replies are still in English.
- Viewing slots are fixed at 11:00 and 16:00 Dubai time, Monday to Saturday, one hour long. Change them in the "Pick Free Slots" node.
- The reminder uses an n8n Wait node, which keeps one paused execution per booking. For a high volume, replace it with a scheduled workflow that reads upcoming viewings from the sheet.
- After a handover the assistant only sends a short holding reply. Your team needs an inbox tool connected to the same number to reply as a person.
- The simulator keeps everything in memory. Restarting it clears the chats and the sheet.
- It does not match leads to listings. That would need your listings data.

## Project layout

```
n8n/lead-agent.workflow.json   importable n8n workflow
simulator/agent.js             conversation logic (rules or LLM)
simulator/server.js            zero-dependency HTTP server
simulator/public/index.html    WhatsApp-style chat and CRM panel
test/agent.test.js             node --test suite
docs/demo-script.md            90 second recording script
```

## About the author

I'm Smarak Kanjilal, an ML and CUDA engineer (M.Tech CSE, IIT Kharagpur, former Applied Scientist intern at Amazon). I build GPU kernels, LLM systems and AI automation for clients, and this repo is one of my public demos.

- Freelancer: https://www.freelancer.com/u/smarakkanjilal
- Fiverr: https://www.fiverr.com/smarakkanjilal
- LinkedIn: https://www.linkedin.com/in/smarak-kanjilal-105474222/
- GitHub: https://github.com/devSmarak972

## License

MIT. See [LICENSE](LICENSE).
