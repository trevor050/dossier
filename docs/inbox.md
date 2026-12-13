# Inbox

The inbox keeps every form submission and chat conversation a site receives, in your own database, next to the visit that led to it. Use it as the one place that holds every request, including the ones whose notification email failed.

- **Forms** are posted by your site's backend with the site's server key. A browser can never add a form to the inbox.
- **Chats** come from your backend the same way, or from the tracker's `chatCapture` option on sites that turn on `chat_capture`.
- Messages are **kept until you delete them**. Event retention never removes them.

## Posting form submissions from your backend

Create a server key for the site once (it is shown once; store it as a server-only secret):

```bash
npx dossier site key shop            # --rotate replaces it
```

Then, in the route that handles your form, store the submission **before** you send the notification email, and record how the email went. The usual order:

1. Validate the submission.
2. Send the email (or skip it when no provider is configured).
3. Post the message to Dossier with `delivery` set to `sent`, `send_failed` or `not_sent`.
4. Tell the visitor it worked once it is stored, even if the email failed: the inbox (and its badge) shows the failure, so the request is never lost.

```bash
curl -X POST 'https://dossier.example.com/api/collect?kind=message' \
  -H "authorization: Bearer $DOSSIER_SERVER_KEY" -H 'content-type: application/json' \
  -d '{"kind":"form","topic":"quote","subject":"Quote request","name":"Pat Example","email":"pat@example.org",
       "body":"Can someone call me?","page":"/contact","delivery":"sent","ip":"203.0.113.7"}'
```

### Next.js (App Router)

```ts
// app/api/contact/route.ts
import { cookies, headers } from 'next/headers';

const DOSSIER = process.env.DOSSIER_COLLECT_URL!; // e.g. https://dossier.example.com/api/collect
const KEY = process.env.DOSSIER_SERVER_KEY!;     // from `dossier site key <site>`; server only, never NEXT_PUBLIC_

async function keepInInbox(message: Record<string, unknown>): Promise<boolean> {
  try {
    const res = await fetch(`${DOSSIER}?kind=message`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function POST(request: Request) {
  const data = await request.json();
  // ... validate name, email, message ...

  let delivery: 'sent' | 'send_failed' | 'not_sent' = 'not_sent';
  // sendEmail: your provider call (Resend, Brevo, SES...), true when the provider accepted it.
  if (process.env.RESEND_API_KEY) delivery = (await sendEmail(data)) ? 'sent' : 'send_failed';

  const h = await headers();
  const stored = await keepInInbox({
    id: crypto.randomUUID(),                 // lets a retry never store it twice
    kind: 'form',
    topic: data.topic,                       // a short key you filter by, e.g. "quote"
    topic_label: 'A quote',                  // how the dashboard names the topic
    subject: data.subject,
    name: data.name,
    email: data.email,
    org: data.organization,
    phone: data.phone,
    body: data.message,
    fields: { role: data.role },             // anything else worth keeping
    page: h.get('referer') ?? '/contact',
    delivery,
    provider: 'resend',
    ip: h.get('cf-connecting-ip') ?? h.get('x-real-ip'), // used in memory to find the visit, never stored
    city: h.get('cf-ipcity'),                // optional: your platform's location headers
    country: h.get('cf-ipcountry'),
    staff: (await cookies()).get('dossier_staff')?.value === '1', // optional: your team's opt-out cookie
  });

  if (!stored && delivery !== 'sent') return Response.json({ error: 'unavailable' }, { status: 503 });
  return Response.json({ ok: true });
}
```

If both the email and Dossier fail, tell the visitor so they can try again or write to you directly.

### Message fields

A request carries `{"messages": [...]}` (at most 50) or a single message object, at most 256 KB.

| Field | Type | Notes |
| --- | --- | --- |
| `kind` | `form` \| `chat` | Default `form`. |
| `id` | string | Your own id for the message (`[A-Za-z0-9_.:-]`, up to 128). A repeat with the same id is not stored again; the response says `duplicate: true`. |
| `ts` | ISO 8601 | Default now. Within the last 7 days. |
| `topic`, `topic_label` | string | A filter key (up to 60) and its display name (up to 120). |
| `subject`, `name`, `email`, `org`, `phone` | string | Up to 300, 200, 254, 200, 40 characters. |
| `body` | string | The message, up to 20,000 characters. Line breaks are kept. |
| `fields` | object | Other fields, up to 30 keys; values are strings (up to 1,000), numbers or booleans. When `name`, `email`, `org` or `phone` is missing, a same-meaning field fills it (`"Your name"`, `"E-mail"`, `"School"`, ...). |
| `page` | path or URL | Where it was sent from. A full URL also sets `host`. |
| `delivery` | `sent` \| `send_failed` \| `not_sent` | Whether the notification email went out. `mailto_fallback` is accepted as `not_sent`. Ignored for chats. |
| `provider` | string | The email provider, shown next to the delivery state. |
| `thread` | string | Chat conversation id. Required for chats unless `sid` is given (the session is then the conversation). |
| `from` | `visitor` \| `operator` \| `bot` \| `form` | Who wrote a chat line (`form` = a pre-chat form). Default `visitor`. |
| `sid`, `vid` | string | The browser's session and visitor ids, when your backend has them. |
| `ip` | string | The visitor's IP. Used in memory to find their visit and network organization; never stored. |
| `host`, `city`, `region`, `country` | string | Optional; otherwise copied from the visit the message joins. |
| `staff` | boolean | A message from your team (a test). |

Strings are trimmed and stripped of control characters; longer values are cut to the limit. A wrong type, an unknown `kind`/`delivery`/`from`, or a message with no `body`, `fields`, `subject`, `name` or `email` gets a `400` with the reason.

The response lists, per message, its id, the session it joined and how:

```json
{"ok":true,"site":"shop","messages":[{"id":"msg_...","session_id":"k2...","joined_by":"form","staff":false,"duplicate":false}]}
```

## The visit behind each message

Each message is attached to at most one session of the same site, with the same rules as [server events](setup.md#server-events): its `sid`; else, for a chat, the session an earlier line of the same thread joined; else a session that sent `form_submit` (the tracker's `forms: true`) within 120 seconds before, on the same page; else a session on the same page within 30 minutes. With `ip`, only sessions from the same network that day qualify; when that day's network salt has already been deleted (messages older than about a day), the message stays unattached rather than being matched on page and time alone. Without `ip`, only an unambiguous match counts. A `sid` whose session started after the message is ignored.

The dashboard shows the visit up to the moment the message was sent: when they arrived and from where (link, campaign, search, social, referral, direct), the landing page, the pages in order, engaged time and device, with links to the person and the session. When retention later deletes that session, the message stays and says the visit is no longer kept.

## Team tests

A message is marked as a team test when it carries `staff: true`, when the session it joined is team traffic, when it comes from a network marked as a team network that day, or when the site itself is a `team` site ([team exclusion](setup.md#team-exclusion)). The inbox hides team tests by default and counts them; the "Team tests" filter shows them.

## Chat capture from the tracker

Chat widgets only expose their text in the browser. To keep transcripts without a backend integration, turn chat capture on for the site and in the tracker:

```bash
npx dossier site set shop chat_capture=true
```

```ts
initDossier({ endpoint: '/a/collect', chatCapture: true });
// then dossier.chat({ event: 'message', from: 'visitor', text }) etc., see setup.md#chat-widgets
```

Lines are stored only when both are on. The collector accepts these messages even with a GPC or DNT header. Chat analytics events (`chat_*`) follow the analytics privacy setting. Each site and network (IPv4 address or IPv6 /64) can store at most 30 lines a minute. The conversation is the widget's `thread` when you pass one, else the visitor's session. For anonymous (cookieless) visitors the collector derives the session itself and never trusts ids from the browser.

Anyone can post to a browser endpoint, so captured lines are treated as unverified:

- They are stored with `source: "browser"`. Operator and bot lines keep their role but show as **"Team · via browser, unverified"**, distinct from lines your backend posts with the server key, which are verified.
- A browser may only start or continue its own conversations. The first line claims the conversation for its session, atomically (two browsers racing for a new thread id cannot both get it); once that session is stored, the claim also covers the visitor's later sessions. A thread that belongs to another session or visitor, a thread your backend started that is not joined to this visitor, or a widget thread id equal to another session's id is refused with `409`.

If your chat provider can call your backend (a webhook), post replies from there instead: they are verified and need no `chat_capture`.

## Dashboard

The Inbox tab lists forms and chat conversations, newest first, all time:

- delivery badges (red when the email failed or was never sent) and a warning with a filter for those;
- filters for delivery, forms or chats, topic, and team tests; search over name, organization, email, subject, text and fields (any line of a chat);
- a row opens the full message or the chat transcript with the pre-chat form, the fields, page, place and network, the visit before sending, other messages from the same visitor or email address, and a delete button;
- a tab badge with the number of new messages in the last 24 hours (team tests never count).

Deep links: `#t=inbox&id=<message id>` and `#t=inbox&cid=<thread id>` (add `site=<id>&` for another site). A deep-linked message always shows (first), even when filters or paging would hide it. The list is paged in the database (`?api=inbox&cursor=<next>`), so search and deep links reach every message however large the inbox is.

## Command line

```bash
npx dossier inbox list [--site shop] [--all] [--after <cursor>] [--staff] [--kind form|chat] [--failed] [--topic quote] [--q text]
npx dossier inbox show <message id | t:<thread>>
npx dossier inbox rm <message id | t:<thread>>
npx dossier inbox rm --visitor <visitor id>
npx dossier inbox rm --email pat@example.org
```

It uses `DATABASE_URL` when set, otherwise the admin API (`DOSSIER_PUBLIC_URL` + `DOSSIER_ADMIN_TOKEN`).

## Deleting

Messages are kept until deleted: one at a time (a chat is deleted as a whole conversation) from the dashboard or `dossier inbox rm`, everything from an email address (`rm --email`, for a deletion request), or everything joined to a visitor (`rm --visitor`). "Delete all data" on a person in the dashboard also deletes the messages joined to them. Deleting by email or visitor always takes whole conversations: a chat whose pre-chat form or any line names the address (in `email` or any field equal to it) or is joined to the visitor is deleted with every line in it, including the team's replies, in one statement. The response counts forms, conversations and messages.

## Reacting to new messages in code

Every stored message is announced in-process, which is where alert rules hook in:

```ts
import { onInboxMessage } from '@trevor050/dossier/server';

const off = onInboxMessage(async ({ site, message, newThread, verified }) => {
  if (message.staff) return;
  const failed = message.delivery === 'send_failed' || message.delivery === 'not_sent';
  // post to a webhook, page someone when `failed`, batch chat lines per `message.thread`...
});
```

Listeners run after the message is stored, in the background (the platform's `waitUntil` when there is one), and their errors are logged without affecting the request. Duplicates (`id` already stored) are not announced again. `verified` is false for lines captured in a browser: do not present a browser "operator" line as your team's.
