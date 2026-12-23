const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../app.js"), "utf8");

function setup() {
  const controls = new Map();
  const document = {
    addEventListener() {},
    querySelector(id) {
      if (!controls.has(id)) controls.set(id, {
        addEventListener(type, handler) { this[type] = handler; },
        validity: { valid: true }
      });
      return controls.get(id);
    }
  };
  const context = vm.createContext({ document, window: document });
  vm.runInContext(source.replace("initializeApp();", ""), context);
  document.querySelector("#copyTagChoices").querySelectorAll = () => [{ value: "A" }];
  const from = document.querySelector("#tagCopySourceMonth");
  const to = document.querySelector("#tagCopyTargetMonth");
  from.value = "2026-10";
  to.value = "2026-11";
  vm.runInContext('tagCopyPeriod = "custom-month"', context);
  const basis = document.querySelector("#tagCopyBasis");
  basis.value = "month";
  return { context, from, to, basis };
}

test("monthly preview and copy keep only the selected tag and existing weekday occurrences", () => {
  const { context, to } = setup();
  const days = [1, 2, 5, 6, 8, 9, 12, 13, 15, 16, 19, 20, 22, 23, 26, 27, 29, 30];
  context.items = days.map(day => ({ date: `2026-10-${String(day).padStart(2, "0")}`, tag: "A" }));
  context.items.push({ date: "2026-09-30", tag: "A" }, { date: "2026-11-01", tag: "A" },
    { date: "2026-10-01", tag: "B" });
  vm.runInContext('shifts = items; currentMonthStart = parseISODate("2026-12-01")', context);
  const plan = context.getTagCopyPlan().filter(item => item.tag === "A");
  assert.equal(plan.length, 18);
  assert.deepEqual(Array.from(plan.filter(item => !item.date), item => item.shift.date),
    ["2026-10-29", "2026-10-30"]);
  const copies = context.getSelectedTagCopies();
  assert.equal(copies.length, 16);
  assert.equal(copies[0].date, "2026-11-05");
  for (const { shift, date, tag } of copies) {
    assert.equal(tag, "A");
    assert.match(date, /^2026-11-/);
    assert.equal(context.parseISODate(date).getDay(), context.parseISODate(shift.date).getDay());
    assert.equal(Math.ceil(Number(date.slice(-2)) / 7), Math.ceil(Number(shift.date.slice(-2)) / 7));
  }
  to.value = "2026-10";
  assert.equal(context.getSelectedTagCopies().length, 0);
  to.value = "2026-12";
  to.validity.valid = false;
  assert.equal(context.getSelectedTagCopies().length, 0);
});

test("fifth weekdays survive leap February only when present, and December rolls into January", () => {
  const { context, from, to } = setup();
  assert.equal(context.moveDateToMonth("2026-10-29", context.parseISODate("2024-02-01")), "2024-02-29");
  assert.equal(context.moveDateToMonth("2026-10-29", context.parseISODate("2025-02-01")), null);
  from.value = "2026-12";
  context.setNextTagCopyMonth();
  assert.equal(to.value, "2027-01");
});

test("holidays on either side never remove scheduled work from tag copies", () => {
  const { context } = setup();
  vm.runInContext(`
    publicHolidays.set("2026-10-09", "한글날");
    holidays.add("2026-11-13");
    shifts = [{ tag: "A", date: "2026-10-09", start: "09:00", end: "11:00" }];
  `, context);
  assert.ok(context.isHoliday("2026-10-09"));
  assert.ok(context.isHoliday("2026-11-13"));
  const copies = context.getSelectedTagCopies();
  assert.equal(copies.length, 1);
  assert.equal(copies[0].date, "2026-11-13");
});

test("work weeks start on the first Monday, include holidays and end on Sunday across the month boundary", () => {
  const { context, basis } = setup();
  basis.value = "weeks";
  vm.runInContext(`
    publicHolidays.set("2026-10-09", "한글날");
    shifts = ["2026-10-01", "2026-10-04", "2026-10-05", "2026-10-09", "2026-10-29",
      "2026-11-01", "2026-11-02"].map(date => ({ date, tag: "A" }));
  `, context);
  assert.deepEqual(Array.from(context.getSelectedTagCopies(), ({ shift, date }) => [shift.date, date]), [
    ["2026-10-05", "2026-11-02"], ["2026-10-09", "2026-11-06"],
    ["2026-10-29", "2026-11-26"], ["2026-11-01", "2026-11-29"]
  ]);
});

test("a fifth work week cannot spill into the next work period", () => {
  const { context, basis, from, to } = setup();
  basis.value = "weeks";
  from.value = "2026-11";
  to.value = "2026-12";
  vm.runInContext(`
    shifts = ["2026-11-29", "2026-11-30", "2026-12-06", "2026-12-07"].map(date => ({ date, tag: "A" }));
  `, context);
  assert.deepEqual(Array.from(context.getTagCopyPlan(), item => item.date), ["2027-01-03", null, null]);
  assert.equal(context.getSelectedTagCopies().length, 1);
});

test("conflicts count each destination shift once, including when two classes overlap it", () => {
  const { context } = setup();
  vm.runInContext(`
    semesters = [{ id: "fall", startDate: "2026-11-01", endDate: "2026-11-15" }];
    timetable = ["수업A", "수업B"].map(title =>
      ({ title, semesterId: "fall", dayOfWeek: 4, start: "10:00", end: "11:00" }));
  `, context);
  const item = { date: "2026-11-05", title: "근무", start: "09:00", end: "10:30" };
  let warning;
  context.confirm = text => { warning = text; return false; };
  assert.ok(context.confirmTimetableConflicts([
    { ...item, end: "10:00" }, { ...item, date: "2026-11-19" }, { ...item, date: "2026-11-01" }
  ], "복사"));
  assert.equal(warning, undefined);
  assert.equal(context.confirmTimetableConflicts([item], "복사"), false);
  assert.match(warning, /일정이 1건/);
  assert.match(warning, /2026-11-05 근무.*수업A.*수업B/);
});

test("weekly tag copy still adds seven days across month boundaries", () => {
  const { context } = setup();
  vm.runInContext(`
    tagCopyPeriod = "week";
    currentWeekStart = parseISODate("2026-10-26");
    shifts = [{ tag: "A", date: "2026-10-29" }];
  `, context);
  assert.equal(context.getSelectedTagCopies()[0].date, "2026-11-05");
});

test("weekly clipboard stores only checked tags and preserves weekday offsets without moving the calendar", () => {
  const { context } = setup();
  vm.runInContext(`
    tagCopyPeriod = "clipboard";
    currentWeekStart = parseISODate("2026-10-26");
    shifts = [
      { tag: "B", date: "2026-10-26" },
      { tag: "A", date: "2026-11-01", title: "지원", start: "11:00", end: "13:00" },
      { tag: "A", date: "2026-11-02" }
    ];
  `, context);
  let saved;
  context.setWeekClipboard = items => { saved = items; };
  context.closeTagCopyModalDialog = () => {};
  context.alert = () => {};
  const submit = () => context.document.querySelector("#tagCopyForm").submit({ preventDefault() {} });
  submit();
  assert.equal(saved.length, 1);
  assert.deepEqual({ ...saved[0] }, {
    title: "지원", tag: "A", dayOffset: 6, start: "11:00", end: "13:00"
  });
  assert.equal(vm.runInContext("toISODate(currentWeekStart)", context), "2026-10-26");
  assert.equal(vm.runInContext("shifts.length", context), 3);
  const previous = saved;
  context.document.querySelector("#copyTagChoices").querySelectorAll = () => [];
  submit();
  assert.equal(saved, previous);
});
