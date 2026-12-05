# Admin order-slip processing

Both Firebase callables require a Google session with a Boolean Admin claim. The inbox is shared by Admins within one environment.

## Mobile contract

- `submitOrderSlipTask({requestId, photoBase64})` accepts an app-generated stable UUID and a standard base64 JPEG. Send one full slip, up to 4 MiB decoded and 16 megapixels. Retry an uncertain submission with the same account, UUID and original bytes. The server applies orientation, removes metadata and stores a normalized private JPEG.
- `readOrderSlipTasks({action: "get", taskId, includePhoto?: boolean})` returns the task summary and `preview`, with `photoBase64` when requested. Poll with photo retrieval omitted. `readOrderSlipTasks({action: "list", cursor?: string})` returns `{tasks, nextCursor}` with newest tasks first, up to 25 per page. The returned cursor is opaque to the app.
- Summaries contain `taskId`, `status`, `failureCode`, `createdAt`, `updatedAt` and `expiresAt`. Timestamps are UTC ISO strings. Status is `QUEUED`, `PROCESSING`, `READY` or `FAILED`. Retries can move a processing task back to queued. Failure codes are `photo_unavailable`, `invalid_preview` and `processing_unavailable`. The worker commits the preview and `READY` together. Failed, pending and expired tasks have no available preview. The app can reopen a ready task without starting new inference.
- The version 1 preview has `sources` with up to 40 `{id, text}` snippets, `prefill`, and `paperAmounts`. Each proposed field has `value`, `confidence` and `sourceLineIds`. Confidence is `high`, `medium`, `low` or `unknown`. Unknown values are null. A citation points to a model-generated transcription staff can verify against the photo.
- `prefill.items` contains separate `productId` and `quantity` fields per photographed line. `prefill.pickup` contains `year`, `month`, `day`, `hour`, `minute` and `meridiem`. Hours are 12-hour and meridiem is AM or PM when known. The other prefill fields are `contactName`, `contactPhoneNumber`, `notes` and `depositReceivedCents`. `paperAmounts` contains `totalCents`, `payCents` and `balanceCents`. An unreadable slip can produce an empty, ready preview.

Resolve contacts with the usual client selector. Refresh catalog revisions and combine repeat product lines after review. Resolve the reviewed local pickup in America/Toronto and fill missing values explicitly. Use existing booking availability and selected blocks for allocation and revision fields. The order flow owns stable order and item UUIDs, current pricing and final validation. Prefill paper PAY as a pending suggestion and confirm cash was actually received before sending `depositReceivedCents`. Set `depositRequiredCents` to zero for this workflow. The task creates no client, order, allocation, payment or receipt.

## Development provisioning and release

1. Fill all `SLIPS_*` settings from [the Functions example](../functions/.env.example) in the target project's ignored dotenv file. Use a distinct runtime service account and Cloud SQL IAM database user. Grant the runtime Cloud SQL Client and Instance User, database CONNECT and public schema USAGE. Set the bucket to `<project>-order-slips` in the Functions region. Use uniform access and enforced public access prevention, with no versioning, soft delete, retention lock or direct mobile access. Set a single Delete lifecycle rule at age 30 days. Grant only object create, get and delete to the runtime on this bucket.
2. Enable Cloud Tasks and Cloud Scheduler. Firebase provisions the regional `processOrderSlipTask` queue and restricts invocation and queue enqueue to the Slips runtime identity. Give the runtime permission to act as itself for the OIDC task target and retain the Cloud Tasks service agent's standard permissions. The scheduler runs reconciliation once per minute. The release operator needs read access to the queue, worker IAM and bucket configuration, in addition to the normal release grants.
3. For Vertex, enable the AI Platform API and grant only `aiplatform.endpoints.predict` to the runtime. Provision and verify access to Gemini 3.8 Flash with Montréal Provisioned Throughput. For OpenAI, enable Secret Manager and provision a project API key in the named secret. Grant the runtime Secret Accessor on that secret alone. Select `openai` explicitly. OpenAI requests send the full slip with `store: false`. Verify the selected provider's processing location, logging and retention before sending real customer images. Provider and model are pinned on the task. Drain pending tasks before changing configuration or removing old credentials. [Vertex data controls](https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/zero-data-retention), [OpenAI data controls](https://developers.openai.com/api/docs/guides/your-data)
4. Review the target schema diff through [the managed release procedure](releases.md). The new maintenance adds only the task table and indexes before registering the compatible schema. It uses the existing guarded schema procedure to preserve order protections and pauses writes while private native checks are temporarily removed and restored. Connector roles get temporary REFERENCES only for registration, then all task privileges are revoked. The follow-up transaction adds the task-state constraint. Verify scoped table grants and catalog column reads before deploying the Functions codebase.

The queue receives task ID and dispatch generation only. Processing is leased and retries are bounded. Expired tasks disappear from reads after 30 days, then the reconciler deletes the stored photo generation before deleting its row. The bucket lifecycle also removes orphaned uploads. SQL backups and provider retention follow their respective environment settings.

After a separately authorized Development release, submit a synthetic complete slip and an ambiguous slip. Verify both can be reopened by a different Admin and Staff-only requests are denied. Observe the saved status and preview, fetch the private photo, and confirm product revisions, capacity and cash confirmation are still resolved in the order editor. Verify the effective privileges, queue, scheduler, bucket, and selected model. Exercise expiry with a disposable fixture. Automated tests use stubbed providers and storage and never call cloud services.

## Run the inbox locally

Install the Functions dependencies with `npm --prefix functions ci` under native Node 22. Use a current Firebase CLI with the SQL Connect emulator installed. For DeepSeek and OpenAI, enter your key in the portal or supply it in the launcher environment.

```sh
# Starts on DeepSeek. Optionally preload DEEPSEEK_API_KEY.
npm --prefix functions run slips:local

# Starts on OpenAI. Optionally preload OPENAI_API_KEY and set SLIPS_OPENAI_MODEL.
npm --prefix functions run slips:local -- --provider openai

# Vertex uses Application Default Credentials for the model project you specify.
npm --prefix functions run slips:local -- --provider vertex --vertex-project YOUR_VERTEX_PROJECT
```

Vertex uses Montréal dedicated serving by default. For US shared serving, set `SLIPS_VERTEX_LOCATION=us` and `SLIPS_VERTEX_REQUEST_TYPE=shared` in the launcher environment.

Wait for **Local slip inbox ready** and open the [Slip Debugger](http://127.0.0.1:4173). In **Model settings**, choose DeepSeek or OpenAI, enter a model ID and API key, and select **Save settings**. New slips use the selected model. The launcher keeps one key per provider in memory and clears them when it stops. Choose or drop a JPEG and select **Run slip**. The portal shows the image next to the saved fields, confidence, source citations, and JSON. Select a recent task to reopen its saved image and result. Open **Conversation** to inspect or copy the exact instructions, text inputs, and replies recorded for transcription and review. Each step shows the provider, model, attempt, elapsed time, and any model-call failure. **Current prompts** shows the instructions for new submissions. Refresh it after the Functions emulator rebuilds. An invalid reply can appear here even when the task has no saved preview. These recordings are local to the disposable database and are cleared when the launcher stops.

To try the portal offline with deterministic replies, use `npm --prefix functions run slips:local -- --fixture`.

### Refresh the local slip catalog

Refresh explicitly with your local Google Application Default Credentials and a production Cloud SQL IAM login with read access to the active catalog and the environment marker.

```sh
MTL_RELEASE_PRODUCTION_SQL_USER='your-production-sql-iam-login' npm --prefix functions run slips:catalog:refresh
```

To use an existing Firebase CLI login with the same Cloud SQL IAM identity, set `MTL_RELEASE_AUTH=firebase` and `MTL_FIREBASE_CLI` to the resolved path of the installed Firebase CLI before running the command.

The command reads the active product UUIDs, English names, and Chinese names from production in a read-only transaction. It saves a private, Git-ignored snapshot at `.local-slip-catalog/products.json` and replaces it only after a successful read. Restart `slips:local` to seed the next disposable database from that snapshot. The portal shows the capture time and active product count. Startup reads only the local file and falls back to synthetic products with a warning if the snapshot is missing or invalid. Fixture mode always uses synthetic products. This seed is for slip matching and excludes prices, capacity, and customer and order data.

You can also use the terminal harness. In another terminal, submit a synthetic JPEG with a handwritten product name, a pickup time, and a PAY amount. The synthetic catalog includes Roast Pork 12 lb and Roast Chicken.

```sh
npm --prefix functions run slips:submit -- /path/to/synthetic-slip.jpg
```

The harness signs in to the local Auth emulator, submits via the Firebase callable, and polls the saved task. The Tasks emulator invokes the actual Functions worker. The request UUID and status go to stderr. The final task, including the app preview, goes to stdout. To resume polling after a lost response, pass the printed request UUID as the second argument with the original JPEG.

Edit the instructions in [model.ts](../functions/src/slips/model.ts) or the corresponding TypeScript logic. Wait for TypeScript to report a clean build and the Functions emulator to reload, then submit again without a request UUID to start a fresh two-pass model run. Check the preview’s sources, item quantity, pickup, and PAY against the synthetic image. Press Ctrl-C in the launcher to discard the local project, database, and photos. The live workflow sends the JPEG to the selected model provider. Use synthetic slips for prompt testing.

Restart the local launcher after changing the portal or local database setup.

The local project uses loopback port 4173 for the portal, 5001, 9099, 9399, and 9499 for the emulators, and PostgreSQL on 15433. Its Auth, queue and database are disposable. A table in the disposable database provides private, generation-checked photo storage. The existing emulator tests exercise reconciliation, retries, and cleanup. The local launcher leaves scheduled reconciliation to the deployed environment.

For deterministic end-to-end verification with no external model calls, stop any Firebase servers on the same ports and run:

```sh
npm --prefix functions run test:slips:local
```
