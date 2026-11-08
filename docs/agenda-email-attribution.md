# Agenda email attribution

The weekly-call reminder and agenda selection behavior in `src/node/agenda-sending.ts` were adapted from the Go `agent-new-v2` / noti-agent implementation. The TypeScript implementation uses Nodemailer, marked and sanitize-html rather than the Go runtime. Its calendar selection deliberately treats headings as calendar dates and chooses the two newest dated sections for stale fallback.

The source license notice is reproduced below. The repository's existing top-level Ownly license remains unchanged. This attribution does not copy or relicense the Go project's MLS crate or any protocol implementation.

```text
MIT License

Copyright (c) 2025 the noti-agent authors
Copyright 2025 Varun Patil (Ownly — portions reimplemented in this project)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
