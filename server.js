const crypto = require("crypto");
const fs = require("fs/promises");
const http = require("http");
const path = require("path");
const ExcelJS = require("exceljs");
const { Pool } = require("pg");
const { holidays: fetchKoreanPublicHolidays } = require("@kyungseopk1m/holidays-kr");
const { createCanvas, DOMMatrix, ImageData, Path2D } = require("@napi-rs/canvas");
const koreanLanguage = require("@tesseract.js-data/kor");
const pdfParse = require("pdf-parse");
const querystring = require("querystring");
const { createWorker, PSM } = require("tesseract.js");

globalThis.DOMMatrix ||= DOMMatrix;
globalThis.ImageData ||= ImageData;
globalThis.Path2D ||= Path2D;

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3000);
const USERNAME = process.env.WORKLOG_USERNAME || "admin";
const PASSWORD = process.env.WORKLOG_PASSWORD || "1q2w3e4r";
const SESSION_SECRET = process.env.SESSION_SECRET || "change-this-session-secret";
const SESSION_COOKIE = "worklog_session";
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;
const ACCESS_TOUCH_INTERVAL_MS = 60 * 1000;
const DATABASE_URL = process.env.DATABASE_URL || "";
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, "data");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const CALENDAR_DATA_FILE = path.join(DATA_DIR, "calendar-data.json");
const APP_SETTINGS_FILE = path.join(DATA_DIR, "app-settings.json");
const PUBLIC_PATHS = new Set(["/login", "/login.html", "/register", "/register.html", "/styles.css", "/favicon.ico"]);
const ROLES = new Set(["user", "admin"]);
const MAX_WORKLOG_PDF_PAGES = 12;

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml"
};

if (!process.env.SESSION_SECRET) {
  console.warn("SESSION_SECRET is not set. Set it in production to keep sessions private.");
}

let dbPool = null;
const lastAccessWrites = new Map();

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host}`);
    const pathname = normalizePath(url.pathname);
    const session = getSession(request);

    if (pathname === "/health") {
      sendText(response, 200, "ok");
      return;
    }

    if (session && shouldRecordUserAccess(request.method, pathname)) {
      await touchUserAccessSafely(session.sub);
    }

    if (request.method === "GET" && ["/release-notes.js", "/release-notes-ui.js"].includes(pathname)) {
      await serveFile(response, pathname.slice(1));
      return;
    }
    if (request.method === "GET" && (pathname === "/login" || pathname === "/login.html")) {
      if (session) {
        redirect(response, "/");
        return;
      }
      await serveFile(response, "login.html");
      return;
    }

    if (request.method === "GET" && (pathname === "/register" || pathname === "/register.html")) {
      if (session) {
        redirect(response, "/");
        return;
      }
      await serveFile(response, "register.html");
      return;
    }

    if (request.method === "POST" && pathname === "/login") {
      await handleLogin(request, response);
      return;
    }

    if (request.method === "POST" && pathname === "/register") {
      await handleRegister(request, response);
      return;
    }

    if (request.method === "GET" && (pathname === "/admin" || pathname === "/admin.html" || pathname === "/admin.js")) {
      if (!session) {
        redirect(response, "/login");
        return;
      }
      if (session.role !== "admin") {
        redirect(response, "/");
        return;
      }
      await serveFile(response, pathname === "/admin.js" ? "admin.js" : "admin.html");
      return;
    }

    if (request.method === "GET" && pathname === "/api/session") {
      if (!session) {
        sendJson(response, 401, { error: "unauthorized" });
        return;
      }
      const user = await findUser(session.sub);
      sendJson(response, 200, {
        name: user?.name || session.sub,
        email: user?.email || "",
        role: session.role,
        username: session.sub,
        lastAccessAt: user?.lastAccessAt || null
      });
      return;
    }

    if (request.method === "POST" && pathname === "/api/activity") {
      if (!session) {
        sendJson(response, 401, { error: "unauthorized" });
        return;
      }
      response.writeHead(204, { "Cache-Control": "no-store" });
      response.end();
      return;
    }

    if (request.method === "PUT" && pathname === "/api/account") {
      if (!session) { sendJson(response, 401, { error: "로그인이 필요합니다." }); return; }
      const user = await findUser(session.sub);
      const body = await readJsonBody(request);
      if (!user || !verifyPassword(String(body.currentPassword || ""), user.passwordHash)) {
        sendJson(response, 400, { error: "현재 비밀번호를 확인해주세요." }); return;
      }
      const email = normalizeEmail(body.email);
      const password = String(body.password || "");
      if (!isValidEmail(email) || (password && (password.length < 6 || password.length > 256))) {
        sendJson(response, 400, { error: "올바른 이메일과 6~256자 비밀번호를 입력해주세요." }); return;
      }
      if (await findDuplicateUserEmail(email, user.username)) {
        sendJson(response, 409, { error: "이미 사용 중인 이메일입니다." }); return;
      }
      const updated = { ...user, email, passwordHash: password ? hashPassword(password) : user.passwordHash };
      await updateUser(updated);
      setSessionCookie(response, updated);
      sendJson(response, 200, { user: publicUser(updated) });
      return;
    }

    if (request.method === "GET" && pathname === "/api/public-holidays") {
      if (!session) {
        sendJson(response, 401, { error: "unauthorized" });
        return;
      }
      await handleGetPublicHolidays(response, url.searchParams.get("year"));
      return;
    }

    if (request.method === "GET" && pathname === "/api/semesters") {
      if (!session) {
        sendJson(response, 401, { error: "unauthorized" });
        return;
      }
      sendJson(response, 200, { semesters: await loadSemesterSettings() });
      return;
    }

    if (request.method === "POST" && pathname === "/api/semesters") {
      if (!requireAdmin(response, session)) return;
      await handleCreateSemester(request, response);
      return;
    }

    if (request.method === "PUT" && pathname.startsWith("/api/semesters/")) {
      if (!requireAdmin(response, session)) return;
      await handleUpdateSemester(request, response, decodeURIComponent(pathname.slice("/api/semesters/".length)));
      return;
    }

    if (request.method === "DELETE" && pathname.startsWith("/api/semesters/")) {
      if (!requireAdmin(response, session)) return;
      await handleDeleteSemester(response, decodeURIComponent(pathname.slice("/api/semesters/".length)));
      return;
    }

    if (request.method === "GET" && pathname === "/api/course-catalog") {
      if (!session) {
        sendJson(response, 401, { error: "unauthorized" });
        return;
      }
      const semesterId = String(url.searchParams.get("semesterId") || "");
      const courses = (await loadCourseCatalog()).filter((course) => !semesterId || course.semesterId === semesterId);
      sendJson(response, 200, { courses });
      return;
    }

    if (request.method === "POST" && pathname === "/api/course-catalog/import") {
      if (!requireAdmin(response, session)) return;
      await handleImportCourseCatalog(request, response);
      return;
    }

    if (request.method === "GET" && pathname === "/api/users") {
      if (!requireAdmin(response, session)) return;
      const users = await loadUsers();
      sendJson(response, 200, {
        users: users.map(publicUser)
      });
      return;
    }

    if (request.method === "POST" && pathname === "/api/users") {
      if (!requireAdmin(response, session)) return;
      await handleCreateUser(request, response);
      return;
    }

    if (request.method === "PUT" && pathname.startsWith("/api/users/")) {
      if (!requireAdmin(response, session)) return;
      await handleUpdateUser(request, response, session, decodeURIComponent(pathname.slice("/api/users/".length)));
      return;
    }

    if (request.method === "POST" && pathname === "/api/recommendation-patterns") {
      if (!session) { sendJson(response, 401, { error: "unauthorized" }); return; }
      try {
        const input = JSON.parse(await readBody(request, 16000));
        const patterns = (Array.isArray(input.patterns) ? input.patterns : []).slice(0, 56)
          .filter(p => Number.isInteger(p.day) && p.day >= 1 && p.day <= 7 && Number.isInteger(p.start) && p.start >= 0 && p.start < 1440 && Number.isFinite(p.count) && p.count > 0)
          .map(p => ({ day: p.day, start: p.start, count: p.count }));
        const base = (process.env.RECOMMENDATION_LLM_URL || "http://203.250.33.67:30454/v1").replace(/\/$/, "");
        const responseLLM = await fetch(`${base}/chat/completions`, {
          method: "POST", signal: AbortSignal.timeout(20000),
          headers: { "Content-Type": "application/json", ...(process.env.RECOMMENDATION_LLM_KEY ? { Authorization: `Bearer ${process.env.RECOMMENDATION_LLM_KEY}` } : {}) },
          body: JSON.stringify({ model: process.env.RECOMMENDATION_LLM_MODEL || "Qwen/Qwen3.8-Flash-Next-FP8", temperature: 0, max_tokens: 512,
            chat_template_kwargs: { enable_thinking: false },
            messages: [{ role: "system", content: 'Rank historical work patterns by suitability for repeating a weekly routine. Return JSON only: {"patterns":[{"day":1,"start":540}]}. Use only provided day/start pairs, highest priority first.' }, { role: "user", content: JSON.stringify(patterns) }] })
        });
        if (!responseLLM.ok) throw new Error("model unavailable");
        const answer = await responseLLM.json();
        const parsed = JSON.parse(answer.choices[0].message.content.replace(/^```(?:json)?\s*|\s*```$/g, ""));
        const ranked = parsed.patterns.filter(p => patterns.some(x => x.day === p.day && x.start === p.start)).slice(0, 56);
        sendJson(response, 200, { patterns: ranked, model: true });
      } catch {
        sendJson(response, 200, { patterns: [], model: false });
      }
      return;
    }

    if (request.method === "GET" && pathname === "/api/calendar-data") {
      if (!session) {
        sendJson(response, 401, { error: "unauthorized" });
        return;
      }
      sendJson(response, 200, await loadCalendarDataRecord(session.sub));
      return;
    }

    if ((request.method === "PUT" || request.method === "POST") && pathname === "/api/calendar-data") {
      if (!session) {
        sendJson(response, 401, { error: "unauthorized" });
        return;
      }
      await handleSaveCalendarData(request, response, session);
      return;
    }

    if (request.method === "POST" && pathname === "/api/worklog-pdf/parse") {
      if (!session) {
        sendJson(response, 401, { error: "unauthorized" });
        return;
      }
      await handleParseWorklogPdf(request, response);
      return;
    }

    if (request.method === "POST" && pathname === "/logout") {
      clearSessionCookie(response);
      redirect(response, "/login");
      return;
    }

    if (!PUBLIC_PATHS.has(pathname) && !session) {
      redirect(response, "/login");
      return;
    }

    if (pathname === "/favicon.ico") {
      response.writeHead(204);
      response.end();
      return;
    }

    const filePath = pathname === "/" ? "index.html" : pathname.slice(1);
    await serveFile(response, filePath);
  } catch (error) {
    console.error(error);
    sendText(response, 500, "Internal Server Error");
  }
});

if (require.main === module) {
  startServer();
}

async function startServer() {
  await ensureUserStore();
  server.listen(PORT, () => {
    console.log(`Worklog calendar listening on http://0.0.0.0:${PORT}`);
  });
}

async function handleLogin(request, response) {
  const body = querystring.parse(await readBody(request));
  const username = String(body.username || "");
  const password = String(body.password || "");
  const user = await findUser(username);

  if (user && verifyPassword(password, user.passwordHash)) {
    const accessedAt = new Date().toISOString();
    const loggedInUser = {
      ...user,
      lastAccessAt: accessedAt,
      lastLoginAt: accessedAt
    };
    await updateUser(loggedInUser);
    setSessionCookie(response, loggedInUser);
    redirect(response, "/");
    return;
  }

  redirect(response, "/login?error=1");
}

async function handleRegister(request, response) {
  const body = querystring.parse(await readBody(request));
  const userData = validateUserInput({
    email: body.email,
    name: body.name,
    password: body.password,
    role: "user",
    username: body.username
  });

  if (userData.error) {
    redirect(response, `/register?error=${encodeURIComponent(userData.error)}`);
    return;
  }

  const duplicate = await findDuplicateUser(userData.user.username, userData.user.email);
  if (duplicate) {
    redirect(response, `/register?error=${encodeURIComponent(duplicate)}`);
    return;
  }

  const user = {
    createdAt: new Date().toISOString(),
    email: userData.user.email,
    lastAccessAt: new Date().toISOString(),
    lastLoginAt: new Date().toISOString(),
    name: userData.user.name,
    passwordHash: hashPassword(userData.user.password),
    role: "user",
    username: userData.user.username
  };
  await createUser(user);
  setSessionCookie(response, user);
  redirect(response, "/");
}

async function handleGetPublicHolidays(response, yearValue) {
  const year = Number(yearValue);
  const maximumYear = new Date().getFullYear() + 1;
  if (!Number.isInteger(year) || year < 2004 || year > maximumYear) {
    sendJson(response, 400, { error: `공휴일은 2004-${maximumYear}년까지 조회할 수 있습니다.` });
    return;
  }

  try {
    const result = await fetchKoreanPublicHolidays(String(year), undefined, {
      signal: AbortSignal.timeout(8_000)
    });
    if (!result?.success || !Array.isArray(result.data)) {
      throw new Error(result?.message || "공휴일 데이터 응답이 올바르지 않습니다.");
    }
    sendJson(response, 200, {
      holidays: normalizePublicHolidays(result.data),
      source: "한국천문연구원 공공데이터",
      year
    });
  } catch (error) {
    console.error(`Failed to load Korean public holidays for ${year}:`, error.message);
    sendJson(response, 502, { error: "국가공휴일 정보를 불러오지 못했습니다." });
  }
}

function normalizePublicHolidays(items) {
  const byDate = new Map();
  items.forEach((item) => {
    const digits = String(item?.date || "").replace(/\D/g, "");
    if (!/^\d{8}$/.test(digits)) return;
    const date = `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
    const name = String(item?.name || "공휴일").trim() || "공휴일";
    const names = byDate.get(date) || [];
    if (!names.includes(name)) names.push(name);
    byDate.set(date, names);
  });
  return [...byDate.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, names]) => ({ date, name: names.join(" · ") }));
}

async function handleCreateUser(request, response) {
  const body = await readJsonBody(request);
  const userData = validateUserInput(body);

  if (userData.error) {
    sendJson(response, 400, { error: getUserInputErrorMessage(userData.error) });
    return;
  }

  const duplicate = await findDuplicateUser(userData.user.username, userData.user.email);
  if (duplicate) {
    sendJson(response, 409, { error: getUserInputErrorMessage(duplicate) });
    return;
  }

  const user = {
    createdAt: new Date().toISOString(),
    email: userData.user.email,
    lastAccessAt: null,
    lastLoginAt: null,
    name: userData.user.name,
    passwordHash: hashPassword(userData.user.password),
    role: userData.user.role,
    username: userData.user.username
  };
  await createUser(user);

  sendJson(response, 201, {
    user: publicUser(user)
  });
}

async function handleUpdateUser(request, response, session, username) {
  const existing = await findUser(username);
  if (!existing) {
    sendJson(response, 404, { error: "사용자를 찾을 수 없습니다." });
    return;
  }

  const body = await readJsonBody(request);
  const userData = validateUserUpdateInput(body, existing);

  if (userData.error) {
    sendJson(response, 400, { error: getUserInputErrorMessage(userData.error) });
    return;
  }

  const duplicate = await findDuplicateUserEmail(userData.user.email, existing.username);
  if (duplicate) {
    sendJson(response, 409, { error: getUserInputErrorMessage(duplicate) });
    return;
  }

  if (existing.role === "admin" && userData.user.role !== "admin" && await isLastAdmin(existing.username)) {
    sendJson(response, 400, { error: "마지막 관리자 계정의 권한은 일반으로 변경할 수 없습니다." });
    return;
  }

  const user = {
    ...existing,
    email: userData.user.email,
    name: userData.user.name,
    passwordHash: userData.user.password ? hashPassword(userData.user.password) : existing.passwordHash,
    role: userData.user.role
  };
  await updateUser(user);

  if (session.sub.toLowerCase() === user.username.toLowerCase()) {
    setSessionCookie(response, user);
  }

  sendJson(response, 200, {
    user: publicUser(user)
  });
}

async function handleSaveCalendarData(request, response, session) {
  const body = await readJsonBody(request, 1_000_000);
  const data = normalizeCalendarData(body);
  await saveCalendarData(session.sub, data);
  sendJson(response, 200, { ok: true });
}

async function handleCreateSemester(request, response) {
  const body = await readJsonBody(request);
  const result = validateSemesterSetting(body);
  if (result.error) {
    sendJson(response, 400, { error: result.error });
    return;
  }
  const semesters = await loadSemesterSettings();
  const semester = { ...result.semester, id: crypto.randomUUID() };
  semesters.push(semester);
  await saveSemesterSettings(semesters);
  sendJson(response, 201, { semester });
}

async function handleUpdateSemester(request, response, semesterId) {
  const body = await readJsonBody(request);
  const result = validateSemesterSetting(body);
  if (result.error) {
    sendJson(response, 400, { error: result.error });
    return;
  }
  const semesters = await loadSemesterSettings();
  const index = semesters.findIndex((semester) => semester.id === semesterId);
  if (index === -1) {
    sendJson(response, 404, { error: "학기를 찾을 수 없습니다." });
    return;
  }
  semesters[index] = { ...result.semester, id: semesterId };
  await saveSemesterSettings(semesters);
  sendJson(response, 200, { semester: semesters[index] });
}

async function handleDeleteSemester(response, semesterId) {
  const semesters = await loadSemesterSettings();
  const semester = semesters.find((item) => item.id === semesterId);
  if (!semester) {
    sendJson(response, 404, { error: "학기를 찾을 수 없습니다." });
    return;
  }

  const remaining = semesters.filter((item) => item.id !== semesterId);
  const removeUnassigned = semesterId === makeLegacySemesterId(semester);
  const removedTimetableEntries = await deleteSemesterAndTimetables(remaining, semesterId, removeUnassigned);
  sendJson(response, 200, {
    deletedSemester: semester,
    removedTimetableEntries
  });
}

async function handleImportCourseCatalog(request, response) {
  const body = await readRequestBuffer(request, 8_000_000);
  const form = parseMultipartFormData(request.headers["content-type"] || "", body);
  const file = form.files.find((item) => item.name === "file") || form.files[0];
  const semesterId = String(form.fields.find((item) => item.name === "semesterId")?.value || "").trim();
  const semesters = await loadSemesterSettings();
  const semester = semesters.find((item) => item.id === semesterId);

  if (!semester) {
    sendJson(response, 400, { error: "수업을 등록할 학기를 선택해주세요." });
    return;
  }
  if (!file || file.data.length === 0) {
    sendJson(response, 400, { error: "수업시간표 엑셀 파일을 선택해주세요." });
    return;
  }
  if (!/\.xlsx$/i.test(file.filename || "") || !file.data.subarray(0, 2).equals(Buffer.from("PK"))) {
    sendJson(response, 400, { error: "XLSX 형식의 엑셀 파일만 업로드할 수 있습니다." });
    return;
  }

  try {
    const imported = await parseCourseCatalogWorkbook(file.data, semesterId);
    if (imported.courses.length === 0) {
      sendJson(response, 400, { error: "엑셀 파일에서 등록할 수업을 찾지 못했습니다." });
      return;
    }
    const existing = await loadCourseCatalog();
    const previousCount = existing.filter((course) => course.semesterId === semesterId).length;
    const courses = existing.filter((course) => course.semesterId !== semesterId).concat(imported.courses);
    await saveCourseCatalog(courses);
    sendJson(response, 200, {
      courseCount: imported.courses.length,
      previousCount,
      semester,
      skippedRows: imported.skippedRows
    });
  } catch (error) {
    console.error(error);
    sendJson(response, 400, { error: error.message || "수업시간표 엑셀 파일을 읽을 수 없습니다." });
  }
}

async function parseCourseCatalogWorkbook(buffer, semesterId) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const worksheet = workbook.worksheets[0];
  if (!worksheet) throw new Error("엑셀 파일에 시트가 없습니다.");

  const headers = new Map();
  worksheet.getRow(1).eachCell((cell, column) => {
    headers.set(String(cell.text || "").trim(), column);
  });
  const requiredHeaders = ["학과", "교과", "과목-분반", "과목명", "교수", "개설시간 및 강의실"];
  const missingHeaders = requiredHeaders.filter((header) => !headers.has(header));
  if (missingHeaders.length > 0) {
    throw new Error(`필수 열이 없습니다: ${missingHeaders.join(", ")}`);
  }

  const courses = [];
  const skippedRows = [];
  const value = (row, header) => {
    const column = headers.get(header);
    return column ? String(row.getCell(column).text || "").trim() : "";
  };
  for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    const code = value(row, "과목-분반");
    const title = value(row, "과목명");
    if (!code && !title) continue;
    const scheduleText = value(row, "개설시간 및 강의실");
    const meetings = parseCourseSchedule(scheduleText);
    if (!code || !title || meetings.length === 0) {
      skippedRows.push(rowNumber);
      continue;
    }
    const course = normalizeCourseCatalogEntry({
      capacity: value(row, "인원"),
      category: value(row, "교과"),
      code,
      credits: value(row, "학점"),
      department: value(row, "학과"),
      hours: value(row, "시수"),
      id: makeCourseCatalogId(semesterId, code),
      meetings,
      professor: value(row, "교수"),
      program: value(row, "과정"),
      rank: value(row, "직위"),
      scheduleText,
      semesterId,
      subMajor: value(row, "세부전공"),
      title
    });
    if (course) courses.push(course);
  }

  return {
    courses: courses.filter(Boolean).sort(compareCourseCatalogEntries),
    skippedRows
  };
}

function parseCourseSchedule(value) {
  const schedule = String(value || "").trim();
  const dayMap = { 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6, 일: 7 };
  const meetings = [];
  const pattern = /([월화수목금토일])[^()]*\((\d{1,2}:\d{2})\s*[-~～〜–]\s*(\d{1,2}:\d{2})\)\(([^)]*)\)/g;
  let match;
  while ((match = pattern.exec(schedule))) {
    const start = normalizeWorklogTime(match[2]);
    const end = normalizeWorklogTime(match[3]);
    if (!start || !end || worklogTimeToMinutes(end) <= worklogTimeToMinutes(start)) continue;
    meetings.push({
      dayOfWeek: dayMap[match[1]],
      end,
      room: String(match[4] || "").trim().slice(0, 80),
      start
    });
  }
  return meetings;
}

function normalizeCourseCatalogEntry(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const semesterId = String(value.semesterId || "").trim();
  const code = String(value.code || "").trim().slice(0, 40);
  const title = String(value.title || "").trim().slice(0, 120);
  const meetings = Array.isArray(value.meetings)
    ? value.meetings.map((meeting) => normalizeCourseMeeting(meeting)).filter(Boolean)
    : [];
  if (!semesterId || !code || !title || meetings.length === 0) return null;
  return {
    capacity: String(value.capacity || "").trim().slice(0, 20),
    category: String(value.category || "").trim().slice(0, 40),
    code,
    credits: String(value.credits || "").trim().slice(0, 20),
    department: String(value.department || "").trim().slice(0, 120),
    hours: String(value.hours || "").trim().slice(0, 20),
    id: String(value.id || makeCourseCatalogId(semesterId, code)),
    meetings,
    professor: String(value.professor || "").trim().slice(0, 80),
    program: String(value.program || "").trim().slice(0, 40),
    rank: String(value.rank || "").trim().slice(0, 40),
    scheduleText: String(value.scheduleText || "").trim().slice(0, 300),
    semesterId,
    subMajor: String(value.subMajor || "").trim().slice(0, 80),
    title
  };
}

function normalizeCourseMeeting(value) {
  const dayOfWeek = Number(value?.dayOfWeek);
  const start = normalizeWorklogTime(value?.start);
  const end = normalizeWorklogTime(value?.end);
  if (!Number.isInteger(dayOfWeek) || dayOfWeek < 1 || dayOfWeek > 7 || !start || !end) return null;
  if (worklogTimeToMinutes(end) <= worklogTimeToMinutes(start)) return null;
  return {
    dayOfWeek,
    end,
    room: String(value?.room || "").trim().slice(0, 80),
    start
  };
}

function makeCourseCatalogId(semesterId, code) {
  const digest = crypto.createHash("sha256")
    .update(`${semesterId}|${code}`)
    .digest("hex")
    .slice(0, 16);
  return `course-${digest}`;
}

function compareCourseCatalogEntries(left, right) {
  return left.department.localeCompare(right.department, "ko-KR")
    || left.title.localeCompare(right.title, "ko-KR")
    || left.code.localeCompare(right.code, "ko-KR");
}

async function handleParseWorklogPdf(request, response) {
  const body = await readRequestBuffer(request, 8_000_000);
  const form = parseMultipartFormData(request.headers["content-type"] || "", body);
  const file = form.files.find((item) => item.name === "file") || form.files[0];
  if (!file || file.data.length === 0) {
    sendJson(response, 400, { error: "PDF 파일을 선택해주세요." });
    return;
  }
  if (!file.data.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
    sendJson(response, 400, { error: "PDF 형식의 파일만 업로드할 수 있습니다." });
    return;
  }

  try {
    const entries = await extractWorklogEntriesFromPdf(file.data);
    if (entries.length === 0) {
      sendJson(response, 400, { error: "근무일지에서 가져올 일정을 찾지 못했습니다." });
      return;
    }
    sendJson(response, 200, { entries });
  } catch (error) {
    console.error(error);
    sendJson(response, 400, { error: "PDF 파일을 읽을 수 없습니다." });
  }
}

async function extractWorklogEntriesFromPdf(pdfBuffer) {
  const parsed = await pdfParse(pdfBuffer);
  const textEntries = parseWorklogEntries(parsed.text || "");
  if (textEntries.length > 0) return textEntries;

  const ocrText = await recognizeScannedPdf(pdfBuffer);
  return parseWorklogEntries(ocrText);
}

async function recognizeScannedPdf(pdfBuffer) {
  const images = await renderPdfPages(pdfBuffer);
  const worker = await createWorker(koreanLanguage.code, 1, {
    cacheMethod: "none",
    gzip: koreanLanguage.gzip,
    langPath: koreanLanguage.langPath
  });

  try {
    await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO });
    const pages = [];
    for (const image of images) {
      const result = await worker.recognize(image);
      pages.push(result.data.text || "");
    }
    return pages.join("\n");
  } finally {
    await worker.terminate();
  }
}

async function renderPdfPages(pdfBuffer) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await pdfjs.getDocument({
    CanvasFactory: PdfCanvasFactory,
    data: new Uint8Array(pdfBuffer),
    disableWorker: true
  }).promise;

  try {
    if (document.numPages > MAX_WORKLOG_PDF_PAGES) {
      throw new Error(`PDF page limit exceeded: ${document.numPages}`);
    }

    const images = [];
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const originalViewport = page.getViewport({ scale: 1 });
      const longestSide = Math.max(originalViewport.width, originalViewport.height);
      const scale = Math.min(2.5, 2400 / longestSide);
      const viewport = page.getViewport({ scale });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      await page.render({
        canvasContext: canvas.getContext("2d"),
        viewport
      }).promise;
      images.push(canvas.toBuffer("image/png"));
      page.cleanup();
    }
    return images;
  } finally {
    await document.destroy();
  }
}

class PdfCanvasFactory {
  create(width, height) {
    const canvas = createCanvas(width, height);
    return { canvas, context: canvas.getContext("2d") };
  }

  reset(target, width, height) {
    target.canvas.width = width;
    target.canvas.height = height;
  }

  destroy(target) {
    target.canvas.width = 0;
    target.canvas.height = 0;
    target.canvas = null;
    target.context = null;
  }
}

async function readRequestBuffer(request, maxBytes = 1_000_000) {
  const chunks = [];
  let size = 0;

  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("Request body too large");
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

async function readBody(request, maxBytes = 1_000_000) {
  return (await readRequestBuffer(request, maxBytes)).toString("utf8");
}

async function readJsonBody(request, maxBytes) {
  const body = await readBody(request, maxBytes);
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    return querystring.parse(body);
  }
}

async function serveFile(response, relativePath) {
  const resolved = path.resolve(ROOT, relativePath);
  if (!resolved.startsWith(ROOT)) {
    sendText(response, 403, "Forbidden");
    return;
  }

  try {
    const data = await fs.readFile(resolved);
    const contentType = MIME_TYPES[path.extname(resolved)] || "application/octet-stream";
    response.writeHead(200, {
      "Cache-Control": "no-store",
      "Content-Type": contentType
    });
    response.end(data);
  } catch (error) {
    if (error.code === "ENOENT") {
      sendText(response, 404, "Not Found");
      return;
    }
    throw error;
  }
}

function isAuthenticated(request) {
  return Boolean(getSession(request));
}

function getSession(request) {
  const cookies = parseCookies(request.headers.cookie || "");
  const token = cookies[SESSION_COOKIE];
  if (!token) return false;

  const [payload, signature] = token.split(".");
  if (!payload || !signature) return false;
  if (!safeEqual(sign(payload), signature)) return false;

  try {
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!session.sub || Number(session.exp) <= Date.now()) return false;
    return {
      role: session.role === "admin" ? "admin" : "user",
      sub: String(session.sub)
    };
  } catch {
    return false;
  }
}

function setSessionCookie(response, user) {
  const payload = Buffer.from(JSON.stringify({
    exp: Date.now() + SESSION_MAX_AGE_SECONDS * 1000,
    role: user.role,
    sub: user.username
  })).toString("base64url");
  const token = `${payload}.${sign(payload)}`;
  const secure = process.env.COOKIE_SECURE === "true" ? "; Secure" : "";

  response.setHeader("Set-Cookie", [
    `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}; SameSite=Lax${secure}`
  ]);
}

function clearSessionCookie(response) {
  response.setHeader("Set-Cookie", [
    `${SESSION_COOKIE}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`
  ]);
}

function sign(payload) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
}

async function ensureUserStore() {
  if (DATABASE_URL) {
    await ensureDatabaseUserStore();
    return;
  }

  await ensureFileUserStore();
}

async function ensureDatabaseUserStore() {
  dbPool = new Pool({
    connectionString: DATABASE_URL
  });

  await withDatabaseRetry(async () => {
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS users (
        username TEXT PRIMARY KEY,
        password_hash TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        email TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL CHECK (role IN ('user', 'admin')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_login_at TIMESTAMPTZ,
        last_access_at TIMESTAMPTZ
      )
    `);
    await dbPool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT ''");
    await dbPool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT ''");
    await dbPool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ");
    await dbPool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS last_access_at TIMESTAMPTZ");
    await dbPool.query("UPDATE users SET last_access_at = last_login_at WHERE last_access_at IS NULL AND last_login_at IS NOT NULL");
    await dbPool.query("CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique ON users (lower(email)) WHERE email <> ''");
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS calendar_data (
        username TEXT PRIMARY KEY,
        data JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const adminResult = await dbPool.query("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1");
    if (adminResult.rowCount === 0) {
      await dbPool.query(
        "INSERT INTO users (username, password_hash, name, email, role, created_at) VALUES ($1, $2, $3, $4, $5, NOW()) ON CONFLICT (username) DO NOTHING",
        [USERNAME, hashPassword(PASSWORD), "관리자", "", "admin"]
      );
    }
  });
}

async function withDatabaseRetry(task) {
  let lastError = null;
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      console.warn(`Database is not ready yet. Retry ${attempt}/20.`);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
  throw lastError;
}

async function ensureFileUserStore() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  try {
    await fs.access(USERS_FILE);
  } catch {
    const initialAdmin = {
      createdAt: new Date().toISOString(),
      email: "",
      lastAccessAt: null,
      lastLoginAt: null,
      name: "관리자",
      passwordHash: hashPassword(PASSWORD),
      role: "admin",
      username: USERNAME
    };
    await saveUsers([initialAdmin]);
    return;
  }

  const users = await loadUsers();
  let usersChanged = false;
  users.forEach((user) => {
    if (user.lastAccessAt === undefined) {
      user.lastAccessAt = user.lastLoginAt || null;
      usersChanged = true;
    }
  });
  if (!users.some((user) => user.role === "admin")) {
    users.push({
      createdAt: new Date().toISOString(),
      email: "",
      lastAccessAt: null,
      lastLoginAt: null,
      name: "관리자",
      passwordHash: hashPassword(PASSWORD),
      role: "admin",
      username: USERNAME
    });
    usersChanged = true;
  }
  if (usersChanged) await saveUsers(users);
}

async function loadUsers() {
  if (dbPool) {
    const result = await dbPool.query(
      "SELECT username, password_hash, name, email, role, created_at, last_login_at, last_access_at FROM users ORDER BY created_at ASC, username ASC"
    );
    return result.rows.map((row) => ({
      createdAt: row.created_at.toISOString(),
      email: row.email || "",
      lastAccessAt: row.last_access_at?.toISOString() || null,
      lastLoginAt: row.last_login_at?.toISOString() || null,
      name: row.name || "",
      passwordHash: row.password_hash,
      role: row.role,
      username: row.username
    }));
  }

  try {
    const data = await fs.readFile(USERS_FILE, "utf8");
    const users = JSON.parse(data);
    return Array.isArray(users) ? users : [];
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function saveUsers(users) {
  if (dbPool) {
    throw new Error("saveUsers is not supported for database user store");
  }

  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(USERS_FILE, `${JSON.stringify(users, null, 2)}\n`);
}

async function findUser(username) {
  const normalized = normalizeUsername(username);
  if (dbPool) {
    const result = await dbPool.query(
      "SELECT username, password_hash, name, email, role, created_at, last_login_at, last_access_at FROM users WHERE lower(username) = lower($1) LIMIT 1",
      [normalized]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      createdAt: row.created_at.toISOString(),
      email: row.email || "",
      lastAccessAt: row.last_access_at?.toISOString() || null,
      lastLoginAt: row.last_login_at?.toISOString() || null,
      name: row.name || "",
      passwordHash: row.password_hash,
      role: row.role,
      username: row.username
    };
  }

  const users = await loadUsers();
  return users.find((user) => user.username.toLowerCase() === normalized.toLowerCase());
}

async function createUser(user) {
  if (dbPool) {
    await dbPool.query(
      "INSERT INTO users (username, password_hash, name, email, role, created_at, last_login_at, last_access_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [user.username, user.passwordHash, user.name, user.email, user.role, user.createdAt, user.lastLoginAt || null, user.lastAccessAt || null]
    );
    return;
  }

  const users = await loadUsers();
  users.push(user);
  await saveUsers(users);
}

async function updateUser(user) {
  if (dbPool) {
    await dbPool.query(
      "UPDATE users SET password_hash = $1, name = $2, email = $3, role = $4, last_login_at = $5, last_access_at = $6 WHERE lower(username) = lower($7)",
      [user.passwordHash, user.name, user.email, user.role, user.lastLoginAt || null, user.lastAccessAt || null, user.username]
    );
    return;
  }

  const users = await loadUsers();
  const index = users.findIndex((item) => item.username.toLowerCase() === user.username.toLowerCase());
  if (index === -1) return;
  users[index] = user;
  await saveUsers(users);
}

async function isLastAdmin(username) {
  const users = await loadUsers();
  return users.filter((user) => user.role === "admin" && user.username.toLowerCase() !== username.toLowerCase()).length === 0;
}

function publicUser(user) {
  return {
    createdAt: user.createdAt,
    email: user.email || "",
    lastAccessAt: user.lastAccessAt || null,
    lastLoginAt: user.lastLoginAt || null,
    name: user.name || "",
    role: user.role,
    username: user.username
  };
}

async function loadCalendarData(username) {
  return (await loadCalendarDataRecord(username)).data;
}

async function loadCalendarDataRecord(username) {
  const storageUsername = getStorageUsername(username);
  if (dbPool) {
    const result = await dbPool.query(
      "SELECT data FROM calendar_data WHERE lower(username) = lower($1) LIMIT 1",
      [storageUsername]
    );
    return {
      data: normalizeCalendarData(result.rows[0]?.data || {}),
      exists: result.rowCount > 0
    };
  }

  const calendarData = await loadCalendarDataFile();
  return {
    data: normalizeCalendarData(calendarData[storageUsername] || {}),
    exists: Object.prototype.hasOwnProperty.call(calendarData, storageUsername)
  };
}

async function saveCalendarData(username, data) {
  const storageUsername = getStorageUsername(username);
  const normalizedData = normalizeCalendarData(data);
  if (dbPool) {
    await dbPool.query(
      `INSERT INTO calendar_data (username, data, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (username)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [storageUsername, normalizedData]
    );
    return;
  }

  const calendarData = await loadCalendarDataFile();
  calendarData[storageUsername] = normalizedData;
  await saveCalendarDataFile(calendarData);
}

async function loadCalendarDataFile() {
  try {
    const data = await fs.readFile(CALENDAR_DATA_FILE, "utf8");
    const parsed = JSON.parse(data);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

async function saveCalendarDataFile(calendarData) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(CALENDAR_DATA_FILE, `${JSON.stringify(calendarData, null, 2)}\n`);
}

function getStorageUsername(username) {
  return normalizeUsername(username).toLowerCase();
}

function normalizeCalendarData(data) {
  const source = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  return {
    weekStartsOn: source.weekStartsOn === 1 ? 1 : 0,
    holidays: Array.isArray(source.holidays) ? source.holidays.map(String) : [],
    weekendWorkdays: Array.isArray(source.weekendWorkdays) ? source.weekendWorkdays.map(String) : [],
    shifts: Array.isArray(source.shifts) ? source.shifts.map(normalizeShiftData).filter(Boolean) : [],
    tagColors: normalizePlainObject(source.tagColors),
    tagMealSettings: normalizePlainObject(source.tagMealSettings),
    tagTargetMinutes: normalizePlainObject(source.tagTargetMinutes),
    timetable: Array.isArray(source.timetable) ? source.timetable.map(normalizeTimetableEntry).filter(Boolean) : [],
    weekClipboard: Array.isArray(source.weekClipboard) ? source.weekClipboard.map(normalizeWeekClipboardItem).filter(Boolean) : []
  };
}

function normalizeTimetableEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const dayOfWeek = Number(entry.dayOfWeek);
  const start = normalizeWorklogTime(entry.start);
  const end = normalizeWorklogTime(entry.end);
  const title = String(entry.title || "").trim().slice(0, 80);
  if (!Number.isInteger(dayOfWeek) || dayOfWeek < 1 || dayOfWeek > 7 || !title || !start || !end) return null;
  if (worklogTimeToMinutes(end) <= worklogTimeToMinutes(start)) return null;
  const normalized = {
    dayOfWeek,
    end,
    id: String(entry.id || crypto.randomUUID()),
    semesterId: String(entry.semesterId || ""),
    start,
    title
  };
  const courseCode = String(entry.courseCode || "").trim().slice(0, 40);
  const professor = String(entry.professor || "").trim().slice(0, 80);
  const room = String(entry.room || "").trim().slice(0, 80);
  const sourceCourseId = String(entry.sourceCourseId || "").trim();
  if (courseCode) normalized.courseCode = courseCode;
  if (professor) normalized.professor = professor;
  if (room) normalized.room = room;
  if (sourceCourseId) normalized.sourceCourseId = sourceCourseId;
  return normalized;
}

function normalizeShiftData(shift) {
  if (!shift || typeof shift !== "object") return null;
  return {
    date: String(shift.date || ""),
    end: String(shift.end || ""),
    id: String(shift.id || crypto.randomUUID()),
    start: String(shift.start || ""),
    tag: String(shift.tag || ""),
    title: String(shift.title || "")
  };
}

function normalizeWeekClipboardItem(item) {
  if (!item || typeof item !== "object") return null;
  const dayOffset = Number(item.dayOffset);
  if (!Number.isInteger(dayOffset)) return null;
  return {
    dayOffset,
    end: String(item.end || ""),
    start: String(item.start || ""),
    tag: String(item.tag || ""),
    title: String(item.title || "")
  };
}

function normalizePlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

async function loadSemesterSettings() {
  if (dbPool) {
    const result = await dbPool.query("SELECT key, value FROM app_settings WHERE key IN ('semesters', 'semester')");
    const settings = Object.fromEntries(result.rows.map((row) => [row.key, row.value]));
    return normalizeSemesterCollection(settings.semesters, settings.semester);
  }

  try {
    const data = JSON.parse(await fs.readFile(APP_SETTINGS_FILE, "utf8"));
    return normalizeSemesterCollection(data.semesters, data.semester);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function saveSemesterSettings(semesters) {
  const normalized = normalizeSemesterCollection(semesters);
  if (dbPool) {
    await saveSemesterSettingsToDatabase(dbPool, normalized);
    return;
  }

  await fs.mkdir(DATA_DIR, { recursive: true });
  let settings = {};
  try {
    settings = JSON.parse(await fs.readFile(APP_SETTINGS_FILE, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  settings.semesters = normalized;
  await fs.writeFile(APP_SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`);
}

async function saveSemesterSettingsToDatabase(database, semesters) {
  await database.query(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES ('semesters', $1::jsonb, NOW())
     ON CONFLICT (key)
     DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(semesters)]
  );
}

async function loadCourseCatalog() {
  if (dbPool) {
    return loadCourseCatalogFromDatabase(dbPool);
  }

  try {
    const settings = JSON.parse(await fs.readFile(APP_SETTINGS_FILE, "utf8"));
    return normalizeCourseCatalog(settings.courseCatalog);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function loadCourseCatalogFromDatabase(database) {
  const result = await database.query("SELECT value FROM app_settings WHERE key = 'course_catalog' LIMIT 1");
  return normalizeCourseCatalog(result.rows[0]?.value);
}

async function saveCourseCatalog(courses) {
  const normalized = normalizeCourseCatalog(courses);
  if (dbPool) {
    await saveCourseCatalogToDatabase(dbPool, normalized);
    return;
  }

  await fs.mkdir(DATA_DIR, { recursive: true });
  let settings = {};
  try {
    settings = JSON.parse(await fs.readFile(APP_SETTINGS_FILE, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  settings.courseCatalog = normalized;
  await fs.writeFile(APP_SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`);
}

async function saveCourseCatalogToDatabase(database, courses) {
  await database.query(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES ('course_catalog', $1::jsonb, NOW())
     ON CONFLICT (key)
     DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(courses)]
  );
}

function normalizeCourseCatalog(value) {
  return (Array.isArray(value) ? value : [])
    .map(normalizeCourseCatalogEntry)
    .filter(Boolean)
    .sort(compareCourseCatalogEntries);
}

async function deleteSemesterAndTimetables(remainingSemesters, semesterId, removeUnassigned) {
  const normalizedSemesters = normalizeSemesterCollection(remainingSemesters);
  if (dbPool) {
    const client = await dbPool.connect();
    let removedCount = 0;
    try {
      await client.query("BEGIN");
      await saveSemesterSettingsToDatabase(client, normalizedSemesters);
      const catalog = await loadCourseCatalogFromDatabase(client);
      await saveCourseCatalogToDatabase(client, catalog.filter((course) => course.semesterId !== semesterId));
      const result = await client.query("SELECT username, data FROM calendar_data FOR UPDATE");
      for (const row of result.rows) {
        const data = normalizeCalendarData(row.data);
        const filtered = data.timetable.filter((entry) => (
          entry.semesterId !== semesterId
          && !(removeUnassigned && !entry.semesterId)
        ));
        if (filtered.length === data.timetable.length) continue;
        removedCount += data.timetable.length - filtered.length;
        data.timetable = filtered;
        await client.query(
          "UPDATE calendar_data SET data = $1, updated_at = NOW() WHERE username = $2",
          [data, row.username]
        );
      }
      await client.query("COMMIT");
      return removedCount;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  await saveSemesterSettings(normalizedSemesters);
  const catalog = await loadCourseCatalog();
  await saveCourseCatalog(catalog.filter((course) => course.semesterId !== semesterId));
  const calendarData = await loadCalendarDataFile();
  let removedCount = 0;
  Object.entries(calendarData).forEach(([username, rawData]) => {
    const data = normalizeCalendarData(rawData);
    const filtered = data.timetable.filter((entry) => (
      entry.semesterId !== semesterId
      && !(removeUnassigned && !entry.semesterId)
    ));
    removedCount += data.timetable.length - filtered.length;
    data.timetable = filtered;
    calendarData[username] = data;
  });
  await saveCalendarDataFile(calendarData);
  return removedCount;
}

function normalizeSemesterCollection(value, legacyValue = {}) {
  const hasCollection = Array.isArray(value);
  const source = hasCollection ? value : [];
  const normalized = source
    .map((semester) => {
      const fields = normalizeSemesterSetting(semester);
      if (!fields.name || !fields.startDate || !fields.endDate) return null;
      return {
        ...fields,
        id: String(semester.id || makeLegacySemesterId(fields))
      };
    })
    .filter(Boolean);
  if (hasCollection) return normalized.sort(compareSemesterSettings);

  const legacy = normalizeSemesterSetting(legacyValue);
  if (!legacy.name || !legacy.startDate || !legacy.endDate) return [];
  return [{ ...legacy, id: makeLegacySemesterId(legacy) }];
}

function makeLegacySemesterId(semester) {
  const digest = crypto.createHash("sha256")
    .update(`${semester.name}|${semester.startDate}|${semester.endDate}`)
    .digest("hex")
    .slice(0, 12);
  return `semester-${digest}`;
}

function compareSemesterSettings(left, right) {
  return right.startDate.localeCompare(left.startDate) || left.name.localeCompare(right.name, "ko-KR");
}

function normalizeSemesterSetting(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    endDate: isISODate(source.endDate) ? String(source.endDate) : "",
    name: String(source.name || "").trim().slice(0, 80),
    startDate: isISODate(source.startDate) ? String(source.startDate) : ""
  };
}

function validateSemesterSetting(value) {
  const semester = normalizeSemesterSetting(value);
  if (!semester.name || !semester.startDate || !semester.endDate) {
    return { error: "학기명과 적용 시작일, 종료일을 모두 입력해주세요." };
  }
  if (semester.startDate > semester.endDate) {
    return { error: "학기 종료일은 시작일보다 빠를 수 없습니다." };
  }
  return { semester };
}

function isISODate(value) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return date.getFullYear() === Number(match[1])
    && date.getMonth() === Number(match[2]) - 1
    && date.getDate() === Number(match[3]);
}

function parseMultipartFormData(contentType, body) {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!boundaryMatch) {
    return { fields: [], files: [] };
  }

  const boundary = Buffer.from(`--${boundaryMatch[1] || boundaryMatch[2]}`);
  const headerSeparator = Buffer.from("\r\n\r\n");
  const fields = [];
  const files = [];
  let position = 0;

  while (position < body.length) {
    const boundaryIndex = body.indexOf(boundary, position);
    if (boundaryIndex === -1) break;
    position = boundaryIndex + boundary.length;
    if (body[position] === 45 && body[position + 1] === 45) break;
    if (body[position] === 13 && body[position + 1] === 10) position += 2;

    const headerEnd = body.indexOf(headerSeparator, position);
    if (headerEnd === -1) break;
    const headers = body.slice(position, headerEnd).toString("utf8");
    const contentStart = headerEnd + headerSeparator.length;
    const nextBoundary = body.indexOf(boundary, contentStart);
    if (nextBoundary === -1) break;

    let contentEnd = nextBoundary;
    if (body[contentEnd - 2] === 13 && body[contentEnd - 1] === 10) {
      contentEnd -= 2;
    }
    const data = body.slice(contentStart, contentEnd);
    const disposition = headers.match(/content-disposition:\s*form-data;([^\r\n]+)/i)?.[1] || "";
    const name = disposition.match(/name="([^"]+)"/i)?.[1] || "";
    const filename = disposition.match(/filename="([^"]*)"/i)?.[1] || "";

    if (filename) {
      files.push({ data, filename, name });
    } else if (name) {
      fields.push({ name, value: data.toString("utf8") });
    }
    position = nextBoundary;
  }

  return { fields, files };
}

function parseWorklogEntries(text) {
  const normalizedText = String(text || "")
    .replace(/\r/g, "\n")
    .replace(/(\d)[;：](\d{2})/g, "$1:$2")
    .replace(/(\d{2}\.\d{2}\.\d{2}\.?)/g, "\n$1\n")
    .replace(/(\d{1,2}:\d{2}\s*[~～〜\-–]\s*\d{1,2}:\d{2})/g, "\n$1\n");
  const tokens = normalizedText
    .split(/\n+/)
    .map(normalizeWorklogToken)
    .filter(Boolean);
  const entries = [];
  let index = 0;

  while (index < tokens.length) {
    const date = parseWorklogDate(tokens[index]);
    if (!date) {
      index += 1;
      continue;
    }

    index += 1;
    const ranges = [];
    while (index < tokens.length && parseTimeRange(tokens[index])) {
      ranges.push(parseTimeRange(tokens[index]));
      index += 1;
    }

    const titleLines = [];
    while (index < tokens.length && !parseWorklogDate(tokens[index])) {
      if (isWorklogFooter(tokens[index])) break;
      if (!/^\d+(\.\d+)?$/.test(tokens[index]) && tokens[index].length > 1) {
        titleLines.push(tokens[index]);
      }
      index += 1;
    }

    const title = normalizeWorklogTitle(titleLines.join(" ")) || "근무";
    ranges.forEach((range) => {
      entries.push({
        date,
        end: range.end,
        start: range.start,
        title
      });
    });
  }

  return entries;
}

function parseWorklogDate(value) {
  const match = String(value || "").match(/^(\d{2})\.(\d{2})\.(\d{2})\.?$/);
  if (!match) return "";
  const year = 2000 + Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(year, month - 1, day);
  if (parsed.getFullYear() !== year || parsed.getMonth() !== month - 1 || parsed.getDate() !== day) return "";
  return `${year}-${match[2]}-${match[3]}`;
}

function parseTimeRange(value) {
  const match = String(value || "").match(/^(\d{1,2}:\d{2})\s*[~～〜\-–]\s*(\d{1,2}:\d{2})$/);
  if (!match) return null;
  const start = normalizeWorklogTime(match[1]);
  const end = normalizeWorklogTime(match[2]);
  if (!start || !end || worklogTimeToMinutes(end) <= worklogTimeToMinutes(start)) return null;
  return { end, start };
}

function normalizeWorklogTime(value) {
  const [hours, minutes] = String(value).split(":");
  const numericHours = Number(hours);
  const numericMinutes = Number(minutes);
  if (!Number.isInteger(numericHours) || numericHours < 0 || numericHours > 23) return "";
  if (!Number.isInteger(numericMinutes) || numericMinutes < 0 || numericMinutes > 59) return "";
  return `${String(numericHours).padStart(2, "0")}:${String(numericMinutes).padStart(2, "0")}`;
}

function worklogTimeToMinutes(value) {
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

function normalizeWorklogToken(value) {
  return String(value || "")
    .replace(/^[|ㅣ_\[\]\s]+|[|ㅣ_\[\]\s]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeWorklogTitle(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .replace(/(?:옛|엣|[09])\s*지/g, "엣지")
    .replace(/네이터/g, "데이터")
    .replace(/해\s*석\s*[.·]?\s*실\s*행/g, "해석·실행")
    .replace(/중\s*계/g, "중계")
    .replace(/\s*[-–]\s*/g, "-")
    .replace(/생성 모듈$/, "생성 모듈 구현")
    .trim();
}

function isWorklogFooter(value) {
  const compact = String(value || "").replace(/\s+/g, "");
  return compact.includes("점심식사") || compact.includes("저녁식사");
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("base64url");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("base64url");
  return `scrypt:${salt}:${hash}`;
}

function verifyPassword(password, passwordHash) {
  const [algorithm, salt, hash] = String(passwordHash || "").split(":");
  if (algorithm !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = crypto.scryptSync(String(password), salt, 64);
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function normalizeUsername(username) {
  return String(username || "").trim();
}

function normalizeName(name) {
  return String(name || "").trim();
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function isValidUsername(username) {
  return /^[A-Za-z0-9_.-]{3,40}$/.test(username);
}

function isValidName(name) {
  return name.length >= 1 && name.length <= 80;
}

function isValidEmail(email) {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function validateUserInput(input) {
  const username = normalizeUsername(input.username);
  const password = String(input.password || "");
  const name = normalizeName(input.name);
  const email = normalizeEmail(input.email);
  const role = String(input.role || "user");

  if (!isValidUsername(username)) return { error: "invalid_username" };
  if (password.length < 6) return { error: "invalid_password" };
  if (!isValidName(name)) return { error: "invalid_name" };
  if (!isValidEmail(email)) return { error: "invalid_email" };
  if (!ROLES.has(role)) return { error: "invalid_role" };

  return {
    user: {
      email,
      name,
      password,
      role,
      username
    }
  };
}

function validateUserUpdateInput(input) {
  const password = String(input.password || "");
  const name = normalizeName(input.name);
  const email = normalizeEmail(input.email);
  const role = String(input.role || "user");

  if (password && password.length < 6) return { error: "invalid_password" };
  if (!isValidName(name)) return { error: "invalid_name" };
  if (!isValidEmail(email)) return { error: "invalid_email" };
  if (!ROLES.has(role)) return { error: "invalid_role" };

  return {
    user: {
      email,
      name,
      password,
      role
    }
  };
}

async function findDuplicateUser(username, email) {
  const users = await loadUsers();
  if (users.some((user) => user.username.toLowerCase() === username.toLowerCase())) {
    return "duplicate_username";
  }
  if (users.some((user) => String(user.email || "").toLowerCase() === email.toLowerCase())) {
    return "duplicate_email";
  }
  return "";
}

async function findDuplicateUserEmail(email, currentUsername) {
  const users = await loadUsers();
  if (users.some((user) => (
    user.username.toLowerCase() !== currentUsername.toLowerCase()
    && String(user.email || "").toLowerCase() === email.toLowerCase()
  ))) {
    return "duplicate_email";
  }
  return "";
}

function getUserInputErrorMessage(error) {
  const messages = {
    duplicate_email: "이미 사용 중인 이메일입니다.",
    duplicate_username: "이미 존재하는 아이디입니다.",
    invalid_email: "이메일 형식을 확인해주세요.",
    invalid_name: "이름은 1-80자로 입력해주세요.",
    invalid_password: "비밀번호는 6자 이상으로 입력해주세요.",
    invalid_role: "권한은 일반 또는 관리자만 선택할 수 있습니다.",
    invalid_username: "아이디는 영문, 숫자, 점, 밑줄, 하이픈 3-40자로 입력해주세요."
  };
  return messages[error] || "계정을 만들 수 없습니다.";
}

function shouldRecordUserAccess(method, pathname) {
  if (pathname.startsWith("/api/")) return true;
  if (method !== "GET") return pathname === "/logout";
  return pathname === "/"
    || pathname === "/admin"
    || pathname === "/admin.html"
    || pathname === "/login"
    || pathname === "/login.html";
}

async function touchUserAccessSafely(username) {
  const key = getStorageUsername(username);
  const now = Date.now();
  if (now - Number(lastAccessWrites.get(key) || 0) < ACCESS_TOUCH_INTERVAL_MS) return;
  lastAccessWrites.set(key, now);
  try {
    await touchUserAccess(username, new Date(now).toISOString());
  } catch (error) {
    lastAccessWrites.delete(key);
    console.error(`Failed to update last access for ${key}:`, error.message);
  }
}

async function touchUserAccess(username, accessedAt) {
  if (dbPool) {
    await dbPool.query(
      "UPDATE users SET last_access_at = $1 WHERE lower(username) = lower($2)",
      [accessedAt, username]
    );
    return;
  }

  const users = await loadUsers();
  const index = users.findIndex((user) => user.username.toLowerCase() === String(username).toLowerCase());
  if (index === -1) return;
  users[index] = { ...users[index], lastAccessAt: accessedAt };
  await saveUsers(users);
}

function requireAdmin(response, session) {
  if (!session) {
    sendJson(response, 401, { error: "unauthorized" });
    return false;
  }
  if (session.role !== "admin") {
    sendJson(response, 403, { error: "forbidden" });
    return false;
  }
  return true;
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left));
  const rightBuffer = Buffer.from(String(right));
  if (leftBuffer.length !== rightBuffer.length) return false;
  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function parseCookies(header) {
  return header.split(";").reduce((cookies, item) => {
    const [name, ...parts] = item.trim().split("=");
    if (!name) return cookies;
    cookies[name] = decodeURIComponent(parts.join("="));
    return cookies;
  }, {});
}

function normalizePath(pathname) {
  if (pathname.length > 1 && pathname.endsWith("/")) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

function redirect(response, location) {
  response.writeHead(302, { Location: location });
  response.end();
}

function sendText(response, status, text) {
  response.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8"
  });
  response.end(text);
}

function sendJson(response, status, data) {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8"
  });
  response.end(JSON.stringify(data));
}

module.exports = {
  extractWorklogEntriesFromPdf,
  normalizeCalendarData,
  normalizeCourseCatalogEntry,
  normalizePublicHolidays,
  normalizeSemesterCollection,
  normalizeSemesterSetting,
  normalizeTimetableEntry,
  parseCourseCatalogWorkbook,
  parseCourseSchedule,
  parseWorklogEntries,
  shouldRecordUserAccess
};
