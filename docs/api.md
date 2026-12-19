# API reference

All routes start with `/api/v1`. Routes that need a login take `Authorization: Bearer <accessToken>`.

[Back to the README](../README.md)

## Sign-in

| Method | Path | What it does | Who can |
| --- | --- | --- | --- |
| POST | `/auth/signup` | Create an account; returns an access token and sets a refresh cookie | Anyone |
| POST | `/auth/login` | Log in; same response as signup | Anyone |
| POST | `/auth/refresh` | Swap the refresh cookie for a new access token and a new cookie | Has a refresh cookie |
| POST | `/auth/logout` | End the session and clear the cookie | Anyone |
| GET | `/auth/me` | The logged-in user | Logged in |

The access token lasts 15 minutes and lives only in the web app's memory. The refresh token is in an httpOnly cookie, changes on every use, and if an old one is used again, the whole session is ended (it was probably stolen).

## Workspaces and members

| Method | Path | What it does | Who can |
| --- | --- | --- | --- |
| POST | `/workspaces` | Create a workspace; you become its owner | Logged in |
| GET | `/workspaces` | My workspaces, with my role in each | Logged in |
| GET | `/workspaces/:wid` | One workspace | Viewer and above |
| DELETE | `/workspaces/:wid` | Delete it for everyone (cleanup jobs remove the files and rows) | Owner |
| GET | `/workspaces/:wid/members` | List members | Viewer and above |
| POST | `/workspaces/:wid/members` | Add a registered user by email | Admin and above |
| PATCH | `/workspaces/:wid/members/:uid` | Change a member's role | Admin and above |
| DELETE | `/workspaces/:wid/members/:uid` | Remove a member, or leave (your own id) | Admin and above; anyone to leave |

## Documents

| Method | Path | What it does | Who can |
| --- | --- | --- | --- |
| POST | `/workspaces/:wid/documents` | Start an upload: creates the document, returns a pre-signed upload URL | Member and above |
| POST | `/workspaces/:wid/documents/:did/complete` | Finish an upload: checks the file in S3, queues processing | The uploader, admin, owner |
| GET | `/workspaces/:wid/documents` | List documents with their status, newest first | Viewer and above |
| GET | `/workspaces/:wid/documents/:did` | One document and its status | Viewer and above |
| DELETE | `/workspaces/:wid/documents/:did` | Delete the document, its chunks and its file | The uploader, admin, owner |

## Conversations

| Method | Path | What it does | Who can |
| --- | --- | --- | --- |
| POST | `/workspaces/:wid/conversations` | Start a conversation | Viewer and above |
| GET | `/workspaces/:wid/conversations` | My conversations here, newest first | Viewer and above |
| GET | `/workspaces/:wid/conversations/:cid/messages` | All messages, with sources and citations | Its creator |
| POST | `/workspaces/:wid/conversations/:cid/messages` | Ask a question; the answer streams back (see below) | Its creator |
| DELETE | `/workspaces/:wid/conversations/:cid` | Delete a conversation and its messages | Its creator |

### The answer stream

Asking a question returns `Content-Type: text/event-stream` (Server-Sent Events) on the same POST request:

| Event | When | Data |
| --- | --- | --- |
| `sources` | First, once | The numbered passages the answer may use: file, pages, text |
| `token` | Many times | The next piece of the answer text |
| `done` | Last, on success | The saved message, with its `citations` (for example `[1, 3]`) |
| `error` | Last, on failure | `{ code, message }` |

Problems found before the stream starts (no access, rate limit, Gemini down) come back as a normal JSON error instead.

## Rules

- Roles, highest first: **owner, admin, member, viewer**. You can only give, change or remove a role lower than your own. The owner can't leave.
- Anyone who isn't a member gets **404**, not 403, so they can't even tell the workspace exists.
- One user can't create two workspaces with the same name (letter case ignored). A deleted workspace frees its name.
- Uploads: PDF, DOCX, TXT and MD, up to 50 MB (`MAX_UPLOAD_MB`). The worker checks the real file type from its bytes, not its name.
- Document status: `uploading` → `queued` → `processing` → `ready`, or `failed` with an `errorMessage` that says why.
- Conversations are private: only the person who started one can see it.
- Answers use only `ready` documents of this workspace, made with the same embedding model as the question.
- Answer status: `complete`, `stopped` (the browser closed the stream) or `error` (the model failed part way).

## Rate limits

Each limit is a token bucket in Redis: you can use the whole limit at once, then it fills back up evenly over the time window.

| What | Limit (default) | Counted per |
| --- | --- | --- |
| Questions | 10 per minute | Person |
| Starting uploads | 30 per hour | Person |
| Logins | 10 per 15 minutes | Email address |
| Logins and signups | 50 per 15 minutes | IP address |

Over a limit, the API answers `429 Too Many Requests` with a `Retry-After` header, `RateLimit-Limit` and `RateLimit-Remaining` headers, and a message like "Try again in 12 seconds". If Redis is down, requests are let through at once and the API logs a warning (it "fails open").

## Errors

Every error has the same shape:

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "Some fields are not valid.", "details": [] } }
```

| Status | Common codes |
| --- | --- |
| 400 | `VALIDATION_ERROR`, `INVALID_UPLOAD` |
| 401 | `UNAUTHORIZED`, `TOKEN_EXPIRED` (the web app then refreshes and tries again) |
| 403 | `FORBIDDEN` (a member, but the role is too low) |
| 404 | `NOT_FOUND` (also for workspaces you're not a member of) |
| 409 | `CONFLICT`, `UPLOAD_MISSING` |
| 429 | `RATE_LIMITED` |
| 503 | `AI_UNAVAILABLE` (Gemini didn't answer) |

Every response, error or not, has an `X-Request-Id` header. The same ID is on the request's log lines (nginx, API and worker), so it is the thing to quote when reporting a problem. See [Follow one request](monitoring.md#follow-one-request).

To try the API by hand, open `api/requests.http` in VS Code with the REST Client extension.
