# How your RAG project actually runs

This is a two-app system. The browser talks to a Next.js UI. The UI talks to an Express API. The API stores accounts and chat history in MongoDB, stores searchable text chunks in ChromaDB, and calls Google Gemini (through the OpenAI SDK) to turn text into vectors and to write answers. 

There is no per-user knowledge base. Every logged-in user trains and searches the same Chroma collection, `rag_chatbot`.

```mermaid
flowchart LR
  Browser["Next.js UI :3000"] -->|"REST /api"| Express["Express :5000"]
  Express --> Mongo["MongoDB"]
  Express --> Chroma["ChromaDB :8000"]
  Express --> Gemini["Gemini API"]
```

Two user journeys matter. Training writes knowledge in. Chat reads it back out.

---

## 1. What starts when you run the servers

### Backend boot — [backend/index.js](backend/index.js)

`npm run dev` runs `nodemon index.js`. Node loads that file first.

1. `require("./config")` runs [backend/config/index.js](backend/config/index.js). That loads `.env` with `dotenv`. If `DB_URI`, `JWT_SECRET`, or an API key (`GEMINI_API_KEY` or `OPENAI_API_KEY`) is missing, the process exits immediately.
2. Express is created. Middleware is attached in this order: CORS, JSON body parser (10 MB), URL-encoded bodies, `express-fileupload` (10 MB file cap).
3. Routes are mounted twice: `app.use("/api", routes)` and `app.use("/", routes)`. So `/api/auth/login` and `/auth/login` hit the same handlers. The frontend always uses the `/api` prefix.
4. `notFound` then `errorHandler` from [backend/middleware/error.middleware.js](backend/middleware/error.middleware.js) sit at the end. Any `next(error)` from a controller lands in `errorHandler`, which returns JSON (`ValidationError` 400, duplicate key 409, bad ObjectId 400, everything else 500).
5. `setupSocket(server)` in [backend/socket/index.js](backend/socket/index.js) attaches Socket.IO to the same HTTP server. It listens for `joinSession` and `sendMessage`. The chat page connects to this socket, but the send button does not use it. Real answers go through REST. Details in section 5.
6. `start()` calls `database.connect()` in [backend/utils/database.js](backend/utils/database.js), which is `mongoose.connect(config.database.uri)`. A failed Mongo connection is logged and the server still starts; auth, training, and chat then fail on the first DB call.
7. `vectorStore.initialize()` in [backend/services/vectorStore.service.js](backend/services/vectorStore.service.js) creates a `ChromaClient` pointed at `CHROMA_URL` (default `http://localhost:8000`), calls `heartbeat()`, then `getOrCreateCollection({ name: "rag_chatbot", metadata: { "hnsw:space": "cosine" } })`. Cosine means “how similar are these two vectors,” not “how far apart in raw distance.” If Docker is down, this returns false and the API still listens, but training and query throw later inside `ensureConnection()`.
8. `server.listen(5000)` prints the health URL. `GET /api/health` in [backend/routes/index.js](backend/routes/index.js) only returns `{ success: true }`. It does not check Mongo or Chroma.

Chroma itself is not Node code. [backend/docker-compose.yml](backend/docker-compose.yml) runs `chromadb/chroma` on port 8000 with a persistent volume `chroma_data`.

### Frontend boot — [whatsApp-chat-ui-main/src/app/layout.tsx](whatsApp-chat-ui-main/src/app/layout.tsx)

`npm run dev` starts Next.js 14 on port 3000. The root layout only sets the page title and a toast popup. It does not fetch anything.

The first page is [whatsApp-chat-ui-main/src/app/page.tsx](whatsApp-chat-ui-main/src/app/page.tsx). `Home` reads `localStorage.token`. If a token exists it `router.replace("/dashboard")`. If not, it goes to `/login`.

Every later API call goes through [whatsApp-chat-ui-main/src/lib/api.ts](whatsApp-chat-ui-main/src/lib/api.ts):

- Base URL is `NEXT_PUBLIC_API_URL` (default `http://localhost:5000`) plus `/api`.
- A request interceptor reads `localStorage.token` and sets `Authorization: Bearer <token>`.
- A response interceptor: on HTTP 401, unless the call was login/register or the user is already on those pages, it deletes `token` and `user` and sends the browser to `/login`.

---

## 2. Register and login

### Register — [whatsApp-chat-ui-main/src/app/register/page.tsx](whatsApp-chat-ui-main/src/app/register/page.tsx)

`handleSubmit` checks name, email, and password length (at least 6) in the browser, then calls `authApi.register(name, email, password)`.

That is `POST /api/auth/register`.

Route: [backend/routes/auth.routes.js](backend/routes/auth.routes.js) has no auth middleware on register. It calls `authController.register` in [backend/controllers/auth.controller.js](backend/controllers/auth.controller.js).

`register` does this:

1. Requires `name`, `email`, `password`.
2. `User.findOne({ email })` on the `User` model in [backend/models/user.model.js](backend/models/user.model.js). Duplicate email returns 409.
3. `new User({...}).save()`. The schema `pre("save")` hook hashes the password with `bcrypt.hash(password, saltRounds)` (default 10) before Mongo writes it. The password field is `select: false`, so normal queries never return it.
4. Role from the body is kept only if it is exactly `"agent"`. Anything else, including a client trying to send `"admin"`, is stored as `"user"`. The UI never sends a role, so new accounts are `"user"`. Nothing in the API later checks role. `agent` and `admin` are stored but unused.
5. `jwt.sign({ userId, role }, JWT_SECRET, { expiresIn: "7d" })`.
6. Response: `{ token, user: { id, name, email, role } }`.

The page saves `token` and `user` in `localStorage` and pushes `/dashboard`.

### Login — [whatsApp-chat-ui-main/src/app/login/page.tsx](whatsApp-chat-ui-main/src/app/login/page.tsx)

`handleSubmit` calls `authApi.login` → `POST /api/auth/login` → `authController.login`.

1. `User.findOne({ email }).select("+password")` so the hash is included.
2. `user.comparePassword(password)` runs `bcrypt.compare`.
3. Same JWT payload as register.
4. Frontend stores token and user, then goes to `/dashboard`.

### Staying inside the dashboard

[whatsApp-chat-ui-main/src/app/dashboard/layout.tsx](whatsApp-chat-ui-main/src/app/dashboard/layout.tsx) wraps every `/dashboard/*` page. On mount it checks `localStorage.token`. Missing token sends the user to `/login`. It does not call `GET /api/auth/me`. The name in the sidebar comes from the `user` JSON saved at login. Logout only deletes those two localStorage keys.

`GET /api/auth/me` exists (`auth` middleware, then `getMe`) but the UI never calls it.

The `auth` middleware in [backend/middleware/auth.middleware.js](backend/middleware/auth.middleware.js) reads `Authorization: Bearer ...`, runs `jwt.verify`, and sets `req.user = { userId, role, iat, exp }`. Expired token returns 401 `"Token expired"`.

---

## 3. Dashboard numbers

[whatsApp-chat-ui-main/src/app/dashboard/page.tsx](whatsApp-chat-ui-main/src/app/dashboard/page.tsx) mounts and fires two requests.

**Stats.** `trainingApi.getStats()` → `GET /api/training/stats`.

[backend/routes/training.routes.js](backend/routes/training.routes.js) applies `router.use(auth)` to every training route, then `trainingController.getStats` in [backend/controllers/training.controller.js](backend/controllers/training.controller.js) calls `ragService.getStats()`.

`getStats` in [backend/services/rag.service.js](backend/services/rag.service.js):

- `vectorStore.getStats()` → `collection.count()` in Chroma. That is “how many chunks are stored.”
- `TrainingSource.aggregate` groups Mongo documents by `type` (`pdf`, `docx`, `txt`, `url`, `qna`) and sums `chunkCount` and `characterCount`.
- `TrainingSource.countDocuments({ status: "completed" })` is the source total.

The page shows embeddings, source count, and a bar per type. Bot status is `"Ready"` when `totalEmbeddings > 0`, otherwise `"Not Trained"`.

**Sessions.** `chatApi.getSessions()` → `GET /api/chat/sessions`. That route uses required `auth`. `chatController.getSessions` runs `ChatSession.find({ userId: req.user.userId })`, newest first, limit 50. The dashboard only uses the array length.

---

## 4. Training: how a document becomes searchable

Page: [whatsApp-chat-ui-main/src/app/dashboard/training/page.tsx](whatsApp-chat-ui-main/src/app/dashboard/training/page.tsx).

On load, `loadSources()` calls `GET /api/training/sources` → `ragService.getSources()` → `TrainingSource.find().sort({ createdAt: -1 }).select("-chromaIds")`. The UI lists name, chunk count, character count, and status. The Chroma IDs stay in Mongo so delete can find the vectors, but they are not sent to the browser.

`RAGService` is a singleton (`module.exports = new RAGService()`). Its constructor builds one OpenAI client with `baseURL` defaulting to `https://generativelanguage.googleapis.com/v1beta/openai/` and the Gemini key. Chat and embeddings both use that client. The model names live in config: chat `gemini-flash-lite-latest`, embeddings `gemini-embedding-001`.

### Path A — file upload

Dropzone accepts one PDF, DOCX, or TXT, max 10 MB. `onDrop` calls `trainingApi.uploadFile(file)`, which posts `multipart/form-data` to `POST /api/training/upload-file`.

`uploadFile` checks that `req.files.file` exists, mime type is pdf/docx/txt, and size is under 10 MB. Then `ragService.trainFromFile(file)`.

`trainFromFile` is the ingest pipeline:

1. **Mongo row first.** `TrainingSource.create({ type, name: file.name, source: file.name, status: "processing" })`. `getFileType(mime)` maps the mime to `pdf`, `docx`, or `txt`. If anything later throws, the `catch` sets `status: "failed"` and `errorMessage`, saves, and rethrows. The controller’s `next(error)` becomes a 500 JSON error, and the UI toast shows `error.response.data.error`.
2. **Extract.** `extractTextFromFile(file)` in [backend/utils/textProcessor.js](backend/utils/textProcessor.js):
   - `text/plain`: `file.data.toString("utf-8")`
   - PDF: `pdf-parse` on the buffer, returns `pdfData.text`
   - DOCX: `mammoth.extractRawText({ buffer })`, returns `result.value`
3. **Clean.** `cleanText` strips HTML-looking tags, collapses every run of whitespace (including newlines) into a single space, strips control characters, trims. Text shorter than 20 characters throws `"File contains no usable text content."`
4. **Chunk.** `chunkText(text, 500, 50)` from config `rag.chunkSize` / `rag.chunkOverlap`. It treats 1 token as 4 characters, so a chunk is about 2000 characters with about 200 characters of overlap copied from the end of the previous chunk. It tries to split on paragraphs, then on sentence endings (`.`, `!`, `?`). Because `cleanText` already removed newlines, the paragraph split usually does nothing and sentence splitting does the work. Chunks shorter than 20 characters are dropped.
5. **Embed.** `embeddingService.embedBatch(chunks)` in [backend/services/embedding.service.js](backend/services/embedding.service.js) calls `client.embeddings.create({ model: "gemini-embedding-001", input: batch })`. Batches are 2048 texts. Results are sorted by `index` so vector 0 matches chunk 0. Each vector is a list of numbers (the configured dimension is 3072; the code does not pass a dimension argument, it stores whatever Gemini returns).
6. **Store vectors.** Each chunk gets a `uuid`. Metadata per chunk: `sourceId` (Mongo id), `sourceType`, `sourceName`, `chunkIndex`. `vectorStore.addDocuments` writes to Chroma in batches of 100: `collection.add({ ids, embeddings, documents, metadatas })`. Chroma keeps the original sentence text in `documents` so search can return the words, not only the numbers.
7. **Finish the Mongo row.** `status = "completed"`, `chunkCount`, `characterCount`, `chromaIds` (the uuids), then `source.save()`.

Response to the UI: `"Successfully processed \"file.pdf\" — N chunks created."` The page reloads the source list.

`trainFromFile` accepts an `onProgress` callback (`extracting` 10, `chunking` 25, `embedding` 40, `storing` 70, `complete` 100). The controller never passes one. The UI only shows a spinner until the whole HTTP call returns.

### Path B — website URL

`handleURLSubmit` → `POST /api/training/upload-url` with `{ url }` → `uploadURL` validates `new URL(url)` → `ragService.trainFromURL(url)`.

1. Mongo row: `type: "url"`, `name` is the hostname, `source` is the full URL, `status: "processing"`.
2. `crawlerService.crawl(url, { maxDepth: 3, maxPages: 50 })` in [backend/services/crawler.service.js](backend/services/crawler.service.js). This is a queue (breadth-first):
   - Only links on the same hostname are followed. Fragments, `mailto:`, `tel:`, and `javascript:` are skipped.
   - Each page is `axios.get` with a 10s timeout and a 5 MB cap.
   - Non-HTML responses are skipped.
   - `cleanHTMLContent` in `textProcessor.js` uses Cheerio to delete `script`, `style`, `nav`, `footer`, `header`, forms, ads, and similar nodes, then takes text from `article` / `main` if present, otherwise `body`, then `cleanText`.
   - A page is kept only if cleaned text is longer than 50 characters.
   - Failures on one URL are logged and the crawl continues.
   - Returns `{ text, pagesCrawled, pagesFound, urls }`. Combined text is all kept pages joined by blank lines, then `cleanText` flattens that again.
3. Same chunk → `embedBatch` → `addDocuments` path as files. Metadata also stores `url`.
4. Mongo row is marked completed with chunk count and `chromaIds`.

The HTTP request stays open until the crawl and embeddings finish. A 50-page site can take a while; the button label is just `"Crawling..."`.

### Path C — one question and answer

`handleQnASubmit` → `POST /api/training/add-qna` → `addQnA` requires both fields to be at least 5 characters → `ragService.trainFromQA(question, answer)`.

There is no chunking. `formatQAPair` builds one string: `Question: ...\nAnswer: ...`. `embeddingService.embed` (single text, not batch) creates one vector. One Chroma document is stored with `sourceType: "qna"`. Mongo `chunkCount` is 1.

### Delete one source

Trash icon → `DELETE /api/training/sources/:id` → `ragService.deleteSource(id)`.

1. `TrainingSource.findById`.
2. `vectorStore.deleteDocuments(source.chromaIds)` deletes those ids from Chroma in batches of 100.
3. `TrainingSource.findByIdAndDelete`.

The chat history in Mongo is not touched. Old answers stay. Future questions will not retrieve the deleted chunks.

### Reset everything

Warning icon confirms, then `POST /api/training/reset` → `resetAllData` → `vectorStore.resetCollection()` (delete the Chroma collection and create it again with the same cosine metadata) and `TrainingSource.deleteMany({})`. Chat sessions and messages are left in Mongo.

`uploadedBy` exists on the training schema and is never set. Training is global.

---

## 5. Chat: how a question becomes an answer

Page: [whatsApp-chat-ui-main/src/app/dashboard/chat/page.tsx](whatsApp-chat-ui-main/src/app/dashboard/chat/page.tsx).

On mount it loads sessions with `GET /api/chat/sessions` (same handler as the dashboard).

It also opens a Socket.IO client to `http://localhost:5000` and listens for `botTyping`, `botMessage`, and `sessionCreated`. **The send button never emits `sendMessage`.** `sendMessage()` in the page calls `chatApi.query`, which is HTTP. The socket handlers on the server are a second, unused copy of the same RAG call. If you demo this, describe the REST path. The socket path is wired in [backend/socket/index.js](backend/socket/index.js) but the UI does not drive it. One behavioral difference if it were used: the socket saves the user message first, then loads the last 10 messages (including that new one) and also appends the question again inside `ragService.query`, so the model would see the question twice. REST does not do that.

### The request that actually runs

User presses Enter or Send. The page appends the user bubble locally, then:

`POST /api/chat/query` with `{ query, sessionId }`.

[backend/routes/chat.routes.js](backend/routes/chat.routes.js) uses `optionalAuth` on this route, not required `auth`. A valid Bearer token sets `req.user`. A missing or bad token still continues, with no user. The UI always sends the token.

`chatController.query` in [backend/controllers/chat.controller.js](backend/controllers/chat.controller.js):

1. Rejects an empty query with 400.
2. If `sessionId` is present, `ChatSession.findById`. If missing or not found, `ChatSession.create({ userId: req.user.userId, title: first 60 chars of the question })`. Model: [backend/models/chatSession.model.js](backend/models/chatSession.model.js).
3. Loads history **before** saving the new question: `Message.find({ sessionId }).sort({ createdAt: 1 }).limit(10).select("role content")`. First question in a chat: this array is empty.
4. Saves the user message: `Message.create({ sessionId, role: "user", content: query })`. Model: [backend/models/message.model.js](backend/models/message.model.js).
5. Calls `ragService.query(query, previousMessages)`. This is the retrieval step.
6. Saves the assistant message with `content`, `sources`, and `confidence`.
7. Sets `session.messageCount` to `Message.countDocuments` for that session and saves the session (`updatedAt` changes, so the session list sorts it to the top).
8. Returns `sessionId`, the answer text, the top 3 sources (chunk cut to 200 characters plus `"..."`), each score rounded to 2 decimals, and confidence rounded to 2 decimals.

The page, if this was a new chat, stores `sessionId` and inserts a sidebar row. It appends the assistant bubble. Clicking “N sources” expands chunk text, source type, source name, and the score. `ReactMarkdown` renders the answer.

Opening an old chat calls `GET /api/chat/sessions/:id` → session plus all messages sorted by time. Deleting calls `DELETE /api/chat/sessions/:id`, which `Message.deleteMany` then `ChatSession.findByIdAndDelete`. Vectors are not involved.

### Inside `ragService.query` — the part to explain in an interview

```mermaid
flowchart TD
  Q["User question"] --> E["embeddingService.embed"]
  E --> S["vectorStore.query top 5"]
  S --> Empty{"Any chunks?"}
  Empty -->|no| RefuseEmpty["Reply: no training data"]
  Empty -->|yes| Score["similarity = 1 - distance/2"]
  Score --> Conf{"average score >= 0.72?"}
  Conf -->|no| RefuseLow["Reply: not confident, plus top 3 chunks"]
  Conf -->|yes| Prompt["System prompt with chunks plus last 6 messages"]
  Prompt --> LLM["Gemini chat completion"]
  LLM --> Save["Save assistant message in Mongo"]
```

Step by step in [backend/services/rag.service.js](backend/services/rag.service.js) `query`:

1. **Embed the question** with the same model used at training time (`embeddingService.embed`). Same model is required. A vector from a different model would not be comparable.
2. **Search.** `vectorStore.query({ queryEmbedding, topK: 5 })` calls `collection.query({ queryEmbeddings: [vector], nResults: 5 })`. Chroma’s HNSW index returns the 5 nearest chunks under cosine distance. The service unwraps `results.documents[0]`, `distances[0]`, `metadatas[0]`. There is no metadata filter, so PDF, URL, and Q&A chunks compete in one list.
3. **Nothing stored.** If `documents` is empty, return a fixed sentence telling the user to upload data. `confidence: 0`. The LLM is not called.
4. **Turn distance into a 0–1 score.** Comment in code: cosine distance 0 means identical, 2 means opposite. `score = 1 - distance / 2`. So 1 is a perfect match. Each hit keeps `chunk`, `score`, `sourceType`, `sourceName`.
5. **Confidence gate.** Confidence is the average of those (up to) 5 scores. Config threshold is `0.72`. Below that, the function returns a fixed “I’m not confident…” sentence plus `sources.slice(0, 3)` and does **not** call Gemini. The UI still shows those chunks and the low confidence percent.
6. **Build the prompt** when confidence is high enough. A system message says: answer only from the context, admit if it is not enough, and mention which source. Context is the chunks labeled `[Source 1]:` through `[Source 5]:`. Then the last 6 history messages are appended as `{ role, content }` (`user` / `assistant`). Then the current question is appended as the final user message. History and the current question are separate, so the model sees prior turns plus this question once.
7. **Generate.** `openai.chat.completions.create({ model: "gemini-flash-lite-latest", messages, temperature: 0.3, max_tokens: 1000 })`. Low temperature is there so the wording stays close to the retrieved text. The answer string is `completion.choices[0].message.content`.
8. Return `{ response, sources: top 3, confidence }`. The controller saves that and the page renders it.

That is the whole RAG loop: retrieve a few relevant chunks, refuse if they are a weak match, otherwise let the chat model write the answer from those chunks only.

---

## 6. Where each kind of data lives

- **Mongo `users`:** name, email, bcrypt password, role. Written by register. Read by login and `/auth/me`.
- **Mongo `trainingsources`:** one row per upload, crawl, or Q&A. Holds status, counts, and the Chroma ids needed to delete. Does not hold the chunk text.
- **Chroma collection `rag_chatbot`:** the chunk text, its vector, and small metadata (`sourceId`, `sourceType`, `sourceName`, `chunkIndex`). This is what search reads.
- **Mongo `chatsessions`:** title, `userId`, `messageCount`.
- **Mongo `messages`:** each user and assistant line, plus `sources` and `confidence` on assistant lines.

Deleting a training source removes Mongo metadata and Chroma vectors. It does not rewrite old chat messages. Reset clears Chroma and training rows only.

---

## 7. What to say the project does, in one pass

A person registers, gets a 7-day JWT, and lands on a dashboard that counts Chroma chunks and their own chat sessions. On Training they add a PDF, a same-domain crawl (depth 3, 50 pages), or a single Q&A. The backend extracts text, splits it into ~500-token overlapping pieces, asks Gemini for an embedding per piece, and stores those vectors in Chroma while Mongo remembers the source. On Chat, the question is embedded the same way, Chroma returns the 5 closest chunks, and if their average similarity is at least 0.72, Gemini Flash writes an answer from those chunks plus the last few turns. The answer, a shortened citation list, and the confidence number are saved in Mongo and shown in the UI.
