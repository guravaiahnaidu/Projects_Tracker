"use client";

import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  byDue,
  dailyUpdates,
  departments,
  PROJECT_PRIORITIES,
  projectStatus,
  projects,
  startsInLabel,
  tasks,
  team,
  timeUsed,
  upcomingProjects,
  type Project,
  type ProjectCategory,
  type ProjectPhase,
  type ProjectPriority,
  type ProjectStatus,
  agoLabel,
} from "@/lib/data";
import { api, ApiError, errorMessage, getSessionUser, type ProjectPatch } from "@/lib/api";
import { applyProject, loadMoreProjectHistory, loadProjectHistory, memberId, mutate, nowMs, numericId, SCOPES, setProjectCategory, useStore, type Scope } from "@/lib/store";
import { phaseSummary } from "@/lib/phaseSummary";
import { addDaysIso, isoToLocalDate, minutesBetween } from "@/lib/serverClock";
import { Combobox, DateField } from "./FormControls";
import { useNow, useToday } from "./hooks";
import type { OpenRef } from "./Overview";
import { addDays, control, dueText, NewTaskForm, taskGroup } from "./TasksView";
import { barColor, ConfirmDialog, Modal, ProgressBar, Spinner, StatusBadge } from "./ui";

const UPCOMING_PILL = "inline-block rounded-full border border-st-blue/50 bg-st-blue/8 px-2.5 text-[13px] font-semibold leading-6 text-st-blue";

/* ---------- Helpers ---------- */

const PHASES: ProjectPhase[] = [
  "Planning",
  "Development In Progress",
  "Testing In Progress",
  "UAT In Progress",
  "Ready For Deployment",
  "Deployed",
  "On Hold",
];

const PRIORITY_TONE: Record<ProjectPriority, string> = {
  Low: "border-line text-muted",
  Medium: "border-st-blue/50 text-st-blue",
  High: "border-st-orange text-st-orange-strong",
  Critical: "border-st-red bg-st-red/8 text-st-red-strong",
};

function PriorityPill({ priority }: { priority: ProjectPriority }) {
  return (
    <span className={`inline-block rounded-full border px-2 text-[12px] font-semibold leading-5 ${PRIORITY_TONE[priority]}`}>
      {priority}
    </span>
  );
}

// Status cards above the list (same look as the Tasks & Deadlines cards); clicking one shows only those projects.
// Only the look of each status lives here. Which cards appear, their order and their counts come from the loaded
// project records (see phaseSummary); a status the server adds later still gets a card, in the neutral look.
type CardLook = { label: string; sub: string; bar: string; text: string };
const PHASE_LOOK: Partial<Record<string, Omit<CardLook, "label">>> = {
  Planning: { sub: "Scoping the work", bar: "bg-st-orange", text: "text-st-orange-strong" },
  "Development In Progress": { sub: "Being built", bar: "bg-st-blue", text: "text-st-blue" },
  "Testing In Progress": { sub: "Being tested", bar: "bg-st-purple", text: "text-st-purple" },
  "UAT In Progress": { sub: "User acceptance testing", bar: "bg-st-indigo", text: "text-st-indigo" },
  "Ready For Deployment": { sub: "Waiting to go live", bar: "bg-st-teal", text: "text-st-teal" },
  Deployed: { sub: "Live", bar: "bg-st-green", text: "text-st-green" },
  "On Hold": { sub: "Paused for now", bar: "bg-st-amber", text: "text-st-amber-strong" },
};
const phaseLook = (phase: string): CardLook => ({ label: phase, ...(PHASE_LOOK[phase] ?? { sub: "", bar: "bg-st-slate", text: "text-ink" }) });

function PhaseCard({
  card,
  count,
  active,
  total = false,
  onClick,
}: {
  card: CardLook;
  count: number;
  active: boolean;
  total?: boolean; // the All Projects card, set apart from the status cards
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      // Grows to share its row with the others, so hidden statuses never leave gaps.
      className={`flex min-w-[9.5rem] flex-1 basis-40 flex-col overflow-hidden rounded-xl border text-left shadow-sm card-hover ${
        total ? "bg-track/40" : "bg-surface"
      } ${active ? "border-ink ring-2 ring-ink/15" : "border-line"}`}
    >
      <div className={`h-1 ${card.bar}`} />
      <div className="w-full px-3.5 pb-3.5 pt-3.5 xl:px-4">
        <div className={`text-[1.75rem] font-bold leading-none ${card.text}`}>{count}</div>
        <div className="mt-1.5 line-clamp-2 text-[15px] font-semibold leading-snug">{card.label}</div>
        <div className="truncate text-[13px] text-muted">{card.sub}</div>
      </div>
    </button>
  );
}

const STATUS_FILTERS: { value: ProjectStatus | "all"; label: string }[] = [
  { value: "all", label: "All health" },
  { value: "off-track", label: "Off track" },
  { value: "watch", label: "Needs watching" },
  { value: "on-track", label: "On track" },
  { value: "no-schedule", label: "No schedule" },
  { value: "not-started", label: "Not started" },
];

type Sort = "worked" | "attention" | "deadline" | "progress" | "name";

/** One category's search and filters (Live and Upcoming keep their own). */
type ListView = { filter: ProjectStatus | "all"; phase: ProjectPhase | "all"; query: string };
const EMPTY_VIEW: ListView = { filter: "all", phase: "all", query: "" };

const SORTS: { value: Sort; label: string }[] = [
  { value: "worked", label: "Most worked today" },
  { value: "attention", label: "Needs attention first" },
  { value: "deadline", label: "Deadline soonest" },
  { value: "progress", label: "Most progress" },
  { value: "name", label: "Name A to Z" },
];

const attentionRank: ProjectStatus[] = ["off-track", "watch", "no-schedule", "on-track", "not-started"];

const byName = (a: Project, b: Project) => a.name.localeCompare(b.name);
// Soonest deadline first; projects without one go last (a missing date is never treated as a deadline).
// (Comparing two Infinity offsets would give NaN, so missing deadlines are compared explicitly.)
const byDeadline = (a: Project, b: Project) =>
  a.endOffset === null || b.endOffset === null ? Number(a.endOffset === null) - Number(b.endOffset === null) : a.endOffset - b.endOffset;

// Every sort ends with the name, so equal values (no deadline, same progress) always come out in the same order.
const sorters: Record<Exclude<Sort, "worked">, (a: Project, b: Project) => number> = {
  attention: (a, b) =>
    attentionRank.indexOf(projectStatus(a)) - attentionRank.indexOf(projectStatus(b)) || byDeadline(a, b) || byName(a, b),
  deadline: (a, b) => byDeadline(a, b) || byName(a, b),
  progress: (a, b) => b.done - a.done || byDeadline(a, b) || byName(a, b),
  name: byName,
};

/**
 * Work recorded on each project for one day: the distinct employees who logged a task (work date = that day) or a
 * daily work summary for it, and how many tasks. A person with both counts once. Only recorded work, never page views.
 */
function workOn(day: string | null) {
  const byProject = new Map<string, { people: Set<string>; tasks: number }>();
  if (!day) return byProject;
  const entry = (id: string) => {
    let e = byProject.get(id);
    if (!e) byProject.set(id, (e = { people: new Set(), tasks: 0 }));
    return e;
  };
  for (const t of tasks) {
    if (t.workDate !== day) continue;
    const e = entry(t.projectId);
    e.people.add(t.ownerId);
    e.tasks++;
  }
  for (const u of dailyUpdates) if (u.date === day) entry(u.projectId).people.add(u.employeeId);
  return byProject;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const longDate = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

export function healthPoints(p: Project): string[] {
  const status = projectStatus(p);
  const used = timeUsed(p);
  const open = tasks.filter((t) => t.projectId === p.id);
  const overdue = open.filter((t) => taskGroup(t) === "overdue").length;
  const blocked = open.filter((t) => t.state === "blocked").length;
  const points = [
    {
      "off-track": `Behind schedule: ${p.done}% done with ${used}% of the time used`,
      watch: `Slightly behind: ${p.done}% done with ${used}% of the time used`,
      "on-track": `On schedule: ${p.done}% done with ${used}% of the time used`,
      "no-schedule": `${p.done}% done; add a start date and deadline to track the schedule`,
      "not-started": startsInLabel(p),
    }[status],
  ];
  if (overdue) points.push(`${plural(overdue, "task")} overdue`);
  if (blocked) points.push(`${plural(blocked, "task")} blocked`);
  if (p.phase === "On Hold") points.push("Put on hold by the project lead");
  if (p.phase === "Planning") points.push("Still in planning");
  return points;
}

function timeLeft(p: Project) {
  if (p.phase === "Deployed") return p.phase;
  const d = p.endOffset;
  if (d === null) return "No deadline";
  if (d < 0) return `${plural(-d, "day")} past deadline`;
  if (d === 0) return "Due today";
  return plural(d, "day");
}

/* ---------- Pieces ---------- */

const sectionTitle = "text-sm font-semibold uppercase tracking-wider text-muted";
const tile = "rounded-lg bg-track/50 px-3.5 py-2.5";
const outlineBtn = "rounded-lg border border-line bg-surface px-4 text-[15px] hover:bg-track/50";
const panel = "rounded-xl border border-line bg-surface p-5 shadow-sm";

function Tile({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className={tile}>
      <div className="mb-1 text-sm text-muted">{label}</div>
      {children}
    </div>
  );
}

function ProjectCard({
  p,
  now,
  onSelect,
}: {
  p: Project;
  now: Date | null;
  onSelect: () => void;
}) {
  const status = projectStatus(p);
  const used = timeUsed(p);
  return (
    <button
      onClick={onSelect}
      className="w-full rounded-xl border border-line bg-surface px-4 py-3 text-left shadow-sm card-hover"
    >
      <div className="flex items-start justify-between gap-3">
        <h3 className="pt-0.5 text-base font-bold">{p.name}</h3>
        <StatusBadge status={status} />
      </div>
      <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-sm text-muted">
        {p.category === "upcoming" && (
          <span className="inline-block rounded-full border border-st-blue/50 bg-st-blue/8 px-2 text-[12px] font-semibold leading-5 text-st-blue">Upcoming</span>
        )}
        <span className="inline-block rounded-full border border-line px-2 text-[12px] font-semibold leading-5 text-ink">{p.phase}</span>
        {p.priority !== "Medium" && <PriorityPill priority={p.priority} />}
        <span>
          {p.client && `${p.client} · `}
          {p.department} · {p.lead ? `Lead ${p.lead}` : "No lead"}
        </span>
      </p>
      <div className="mt-2.5">
        <ProgressBar done={p.done} time={used} status={status} />
      </div>
      <div className="mt-1.5 flex flex-wrap justify-between gap-x-4 text-[13px] text-muted">
        <span>
          {p.done}% done{status !== "not-started" && status !== "no-schedule" && ` · ${used}% of time used`}
        </span>
        <span suppressHydrationWarning>{now && (p.endDate ? `Due ${longDate(isoToLocalDate(p.endDate))}` : "No deadline")}</span>
      </div>
    </button>
  );
}

function Timeline({ list, now, onSelect }: { list: Project[]; now: Date | null; onSelect: (id: string) => void }) {
  if (!now) return null;
  // Projects without both dates have no bar; they are listed with a note instead.
  const from = Math.min(0, ...list.flatMap((p) => (p.startOffset === null ? [] : [p.startOffset])));
  const to = Math.max(0, ...list.flatMap((p) => (p.endOffset === null ? [] : [p.endOffset])));
  const first = addDays(now, from);
  const start = new Date(first.getFullYear(), first.getMonth(), 1);
  const lastDay = addDays(now, to);
  const end = new Date(lastDay.getFullYear(), lastDay.getMonth() + 1, 1);
  const span = end.getTime() - start.getTime();
  const pos = (d: Date) => ((d.getTime() - start.getTime()) / span) * 100;

  const months: Date[] = [];
  for (let m = new Date(start); m < end; m = new Date(m.getFullYear(), m.getMonth() + 1, 1)) months.push(m);
  const todayPos = pos(addDays(now, 0));

  return (
    <section className="rounded-xl border border-line bg-surface p-5 shadow-sm">
      <div className="overflow-x-auto">
        <div className="min-w-[760px]">
          <div className="grid grid-cols-[15rem_minmax(0,1fr)] border-b border-line pb-2 text-sm text-muted">
            <span>Project</span>
            <div className="relative h-5">
              {months.map((m) => (
                <span key={m.getTime()} className="absolute top-0 border-l border-line pl-1.5" style={{ left: `${pos(m)}%` }}>
                  {m.toLocaleDateString("en-GB", { month: "short", year: "2-digit" })}
                </span>
              ))}
            </div>
          </div>
          <ul>
            {list.map((p) => {
              const status = projectStatus(p);
              const dated = p.startOffset !== null && p.endOffset !== null;
              const left = dated ? pos(addDays(now, p.startOffset!)) : 0;
              const width = dated ? pos(addDays(now, p.endOffset!)) - left : 0;
              return (
                <li key={p.id}>
                  <button
                    onClick={() => onSelect(p.id)}
                    className="grid w-full grid-cols-[15rem_minmax(0,1fr)] items-center border-b border-line py-4 text-left hover:bg-track/30"
                  >
                    <span className="pr-4">
                      <span className="block font-semibold">{p.name}</span>
                      <span className="text-sm text-muted">{p.lead || "No lead"}</span>
                    </span>
                    <span className="relative block h-8">
                      {months.map((m) => (
                        <span key={m.getTime()} className="absolute inset-y-0 border-l border-line/60" style={{ left: `${pos(m)}%` }} />
                      ))}
                      {dated ? (
                        <span
                          className="absolute top-1 h-6 overflow-hidden rounded-md bg-track"
                          style={{ left: `${left}%`, width: `${width}%` }}
                          title={`${p.done}% done`}
                        >
                          <span className={`block h-full ${barColor(status)}`} style={{ width: `${p.done}%` }} />
                        </span>
                      ) : (
                        <span className="absolute left-2 top-1.5 text-sm text-muted">No dates set</span>
                      )}
                      <span className="absolute -top-1 bottom-[-0.25rem] w-0.5 bg-ink" style={{ left: `${todayPos}%` }} />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          <p className="mt-3 text-sm text-muted">Filled part: work completed. Dark line: today.</p>
        </div>
      </div>
    </section>
  );
}

const DESCRIPTION_MAX = 5000; // matches the backend's PROJECT_DESCRIPTION_MAX

type NewProjectField = "name" | "client" | "department" | "lead" | "start" | "end" | "description" | "accessUrl" | "accessUsername" | "accessPassword";
// Server field names -> form fields, so API validation messages land next to the right input.
const SERVER_FIELDS: Record<string, NewProjectField> = {
  name: "name",
  client: "client",
  department: "department",
  lead_id: "lead",
  start_date: "start",
  end_date: "end",
  description: "description",
  access_url: "accessUrl",
  access_username: "accessUsername",
  access_password: "accessPassword",
};

const ACCESS_CREDENTIAL_MAX = 200; // matches the backend's PROJECT_ACCESS_CREDENTIAL_MAX

/** Empty is fine (optional); otherwise an http(s) address. */
function urlProblem(raw: string): string {
  const value = raw.trim();
  if (!value) return "";
  try {
    const u = new URL(value);
    if ((u.protocol === "http:" || u.protocol === "https:") && u.hostname.includes(".")) return "";
  } catch {}
  return "Enter a valid URL starting with http:// or https://, e.g. https://domain.com.";
}

/** Text input that shows dots until the eye button is clicked. Used for the project login.
 *  Masked with CSS rather than type="password", so browsers and password managers don't treat the
 *  form as a sign-in form and fill in the user's own saved login (they ignore autocomplete="off" there). */
function RevealInput({ id, show, onToggle, label, invalid, ...input }: { id: string; show: boolean; onToggle: () => void; label: string; invalid: boolean } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className="relative">
      <input
        id={id}
        type="text"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        data-lpignore="true"
        data-1p-ignore=""
        data-form-type="other"
        aria-invalid={invalid}
        {...input}
        className={`${control} w-full pr-11 placeholder:text-muted ${show ? "" : "[-webkit-text-security:disc]"} ${invalid ? "border-st-red! focus:ring-st-red/20!" : ""}`}
      />
      <button
        type="button"
        onClick={onToggle}
        aria-label={`${show ? "Hide" : "Show"} ${label}`}
        aria-pressed={show}
        className="absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-r-lg text-muted hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-st-blue/40"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="h-5 w-5" aria-hidden>
          <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
          <circle cx="12" cy="12" r="3" />
          {show && <path d="M4 4l16 16" />}
        </svg>
      </button>
    </div>
  );
}

const leadIdOf = (p: Project) => {
  const id = team.find((m) => m.name === p.lead)?.id;
  return id === undefined ? "" : String(id);
};

/** Creates a project, or edits `project` when given (then only the changed fields are sent, in one request). */
function ProjectDialog({
  project,
  onSaved,
  onDeleted,
  onClose,
  newCategory = "live",
}: {
  project?: Project;
  onSaved: (id: string) => void;
  onDeleted?: () => void;
  onClose: () => void;
  newCategory?: ProjectCategory; // a new project's category (the Projects tab's current view)
}) {
  const editing = !!project;
  const [name, setName] = useState(project?.name ?? "");
  const [client, setClient] = useState(project?.client ?? "");
  const [department, setDepartment] = useState(project?.department ?? "");
  const [lead, setLead] = useState(project ? leadIdOf(project) : ""); // member id
  const [start, setStart] = useState(project?.startDate ?? "");
  const [startTyped, setStartTyped] = useState(false); // text entered but not a valid date
  const [end, setEnd] = useState(project?.endDate ?? "");
  const [endTyped, setEndTyped] = useState(false);
  const [status, setStatus] = useState<ProjectPhase>(project?.phase ?? "Planning");
  const [priority, setPriority] = useState<ProjectPriority>(project?.priority ?? "Medium");
  const [description, setDescription] = useState(project?.description ?? "");
  const [accessUrl, setAccessUrl] = useState(project?.accessUrl ?? "");
  const [accessUsername, setAccessUsername] = useState("");
  const [accessPassword, setAccessPassword] = useState("");
  const [showUsername, setShowUsername] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  // Only managers given the "project login" permission see the username / password; the server enforces it too.
  const canLogin = !!getSessionUser()?.can_manage_project_access;
  // The saved login is not part of the project list; when editing it is fetched once, and the fields stay locked until it arrives.
  const [savedLogin, setSavedLogin] = useState<{ username: string; password: string } | null>(null);
  const [loginState, setLoginState] = useState<"loading" | "ready" | "error">(editing && canLogin ? "loading" : "ready");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [touched, setTouched] = useState<Partial<Record<NewProjectField, boolean>>>({});
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState("");
  const [serverFields, setServerFields] = useState<Partial<Record<NewProjectField, string>>>({});

  useEffect(() => {
    if (!project || !canLogin) return;
    let live = true;
    api
      .getProjectAccess(numericId(project.id))
      .then((login) => {
        if (!live) return;
        setSavedLogin(login);
        setAccessUsername(login.username);
        setAccessPassword(login.password);
        setLoginState("ready");
      })
      .catch(() => live && setLoginState("error"));
    return () => {
      live = false;
    };
  }, [project, canLogin]);

  const clean = (s: string) => s.trim().replace(/\s+/g, " ");
  const departmentOptions = departments.map((d) => ({ value: d, label: d }));
  // Inactive people are not offered as leads; people on leave are, but marked.
  const leadOptions = team
    .filter((m) => m.id !== undefined && (m.status !== "inactive" || (project && m.name === project.lead)))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((m) => ({ value: String(m.id), label: m.name, hint: m.status === "on_leave" ? "On leave" : m.title }));
  const duplicate = [...projects, ...upcomingProjects].find((p) => p.id !== project?.id && p.name.toLowerCase() === clean(name).toLowerCase());
  const statusOptions = PHASES;

  const problems: Partial<Record<NewProjectField, string>> = {
    name: !clean(name) ? "Enter a project name." : "",
    client: "", // optional
    department: !clean(department) ? "Select a domain." : "",
    lead: "", // optional
    start: startTyped ? "Enter the start date as dd-mm-yyyy." : "", // optional
    end: endTyped
      ? "Enter the deadline as dd-mm-yyyy."
      : start && end && end <= start
          ? "The deadline must be after the start date."
          : "",
    description: description.length > DESCRIPTION_MAX ? `Keep the description under ${DESCRIPTION_MAX} characters.` : "",
    accessUrl: urlProblem(accessUrl),
    accessUsername: accessUsername.length > ACCESS_CREDENTIAL_MAX ? `Keep the username under ${ACCESS_CREDENTIAL_MAX} characters.` : "",
    accessPassword: accessPassword.length > ACCESS_CREDENTIAL_MAX ? `Keep the password under ${ACCESS_CREDENTIAL_MAX} characters.` : "",
  };
  const order: NewProjectField[] = ["name", "client", "department", "lead", "start", "end", "accessUrl", "accessUsername", "accessPassword", "description"];
  const firstProblem = order.find((f) => problems[f]);
  const errorFor = (f: NewProjectField) => serverFields[f] || ((attempted || touched[f]) && problems[f]) || "";
  const touch = (f: NewProjectField) => setTouched((t) => ({ ...t, [f]: true }));
  const edited = (f: NewProjectField) => setServerFields((s) => (s[f] ? { ...s, [f]: "" } : s));
  // What the form would save, compared with the stored project when editing.
  const values = {
    name: clean(name),
    client: clean(client),
    department: clean(department),
    lead_id: lead,
    start_date: start,
    end_date: end,
    phase: status,
    priority,
    description: description.trim(),
    access_url: accessUrl.trim(),
    access_username: accessUsername,
    access_password: accessPassword,
  };
  const stored: Partial<typeof values> = project
    ? {
        name: project.name,
        client: project.client,
        department: project.department,
        lead_id: leadIdOf(project),
        start_date: project.startDate ?? "",
        end_date: project.endDate ?? "",
        phase: project.phase,
        priority: project.priority,
        description: project.description,
        access_url: project.accessUrl,
        // Until the saved login has loaded the fields are locked, so "unchanged" is the right comparison.
        access_username: savedLogin?.username ?? accessUsername,
        access_password: savedLogin?.password ?? accessPassword,
      }
    : {};
  const changed = (Object.keys(values) as (keyof typeof values)[]).filter((k) => values[k] !== stored[k]);
  const dirty = editing ? changed.length > 0 || startTyped || endTyped : !!(name || client || department || lead || start || end || description || accessUrl || accessUsername || accessPassword);
  const openTasks = project ? tasks.filter((t) => t.projectId === project.id && t.state !== "done").length : 0;

  const close = () => {
    if (saving || deleting) return;
    if (dirty && !window.confirm(editing ? "Discard your unsaved changes?" : "Discard this new project?")) return;
    onClose();
  };

  const closeConfirm = useCallback(() => setConfirmDelete(false), []);

  const remove = async () => {
    if (!project || deleting) return;
    setDeleting(true);
    setDeleteError("");
    try {
      await mutate(() => api.deleteProject(numericId(project.id)), SCOPES.newProject);
      onDeleted?.();
    } catch (err) {
      setDeleteError(errorMessage(err)); // a 409 says how many tasks still need to go first
      setDeleting(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setAttempted(true);
    if (saving || deleting || (editing && !dirty)) return;
    if (firstProblem) {
      document.getElementById(`np-${firstProblem}`)?.focus();
      return;
    }
    setSaving(true);
    setServerError("");
    setServerFields({});
    try {
      if (project) {
        // Only what changed is sent; the server applies it in one step and logs each change in the history.
        const patch = Object.fromEntries(
          changed.map((k) => [k, k === "lead_id" ? (values.lead_id ? Number(values.lead_id) : null) : (k === "start_date" || k === "end_date") ? values[k] || null : values[k]]),
        ) as ProjectPatch;
        await mutate(() => api.updateProject(numericId(project.id), patch), SCOPES.projectEdit);
        onSaved(project.id);
        return;
      }
      // The server adds the lead (if any) to the team and writes the first history entry.
      const created = await mutate(
        () =>
          api.createProject({
            name: clean(name),
            client: clean(client),
            department: clean(department),
            lead_id: lead ? Number(lead) : null,
            start_date: start || null,
            end_date: end || null,
            phase: status,
            priority,
            description: description.trim(),
            category: newCategory,
            access_url: accessUrl.trim(),
            ...(canLogin ? { access_username: accessUsername, access_password: accessPassword } : {}),
          }),
        SCOPES.newProject,
      );
      onSaved(String(created.id));
    } catch (err) {
      const fields = err instanceof ApiError ? err.fields : {};
      const mapped: Partial<Record<NewProjectField, string>> = {};
      for (const [k, msgs] of Object.entries(fields)) if (SERVER_FIELDS[k]) mapped[SERVER_FIELDS[k]] = msgs[0];
      setServerFields(mapped);
      setServerError(Object.keys(mapped).length ? "Please fix the highlighted fields." : errorMessage(err));
      setSaving(false);
    }
  };

  const label = "mb-1.5 block text-sm font-semibold";
  const req = (
    <span className="text-st-red-strong" aria-hidden>
      {" "}
      *
    </span>
  );
  const invalidCls = (f: NewProjectField) => (errorFor(f) ? "border-st-red! focus:ring-st-red/20!" : "");
  const a11y = (f: NewProjectField) => ({
    invalid: !!errorFor(f),
    describedBy: errorFor(f) ? `np-${f}-error` : undefined,
    onBlur: () => touch(f),
  });
  const err = (f: NewProjectField) => <FieldMessage id={`np-${f}-error`} message={errorFor(f)} />;

  return (
    <Modal
      title={editing ? "Edit Project" : newCategory === "upcoming" ? "New Upcoming Project" : "New Project"}
      onClose={close}
      wide
      footer={
        <>
          {editing && (
            <button
              type="button"
              onClick={() => {
                setDeleteError("");
                setConfirmDelete(true);
              }}
              disabled={saving || deleting}
              className="mr-auto h-10 rounded-lg px-3 text-[15px] font-medium text-st-red-strong hover:bg-st-red/8 disabled:opacity-50"
            >
              Delete project
            </button>
          )}
          {editing && (
            <span className="hidden self-center text-sm text-muted sm:inline" aria-live="polite">
              {dirty ? `${changed.length || 1} unsaved change${changed.length > 1 ? "s" : ""}` : "No changes yet"}
            </span>
          )}
          <button
            type="button"
            onClick={close}
            disabled={saving || deleting}
            className="h-10 rounded-lg border border-line bg-surface px-4 text-[15px] font-medium hover:bg-track/60 disabled:opacity-60"
          >
            Cancel
          </button>
          <button
            type="submit"
            form="new-project-form"
            disabled={saving || deleting || (editing && !dirty)}
            className="h-10 rounded-lg bg-header px-5 text-[15px] font-semibold text-white hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-st-blue/40 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-accent dark:text-header"
          >
            {editing ? (saving ? "Saving..." : "Save changes") : saving ? "Creating..." : "Create project"}
          </button>
        </>
      }
    >
      <form id="new-project-form" onSubmit={submit} noValidate autoComplete="off" className="space-y-4">
        <p className="text-sm text-muted">
          Fields marked <span className="text-st-red-strong">*</span> are required.
        </p>

        <div>
          <label htmlFor="np-name" className={label}>
            Project Name{req}
          </label>
          <input
            id="np-name"
            autoFocus={!editing}
            autoComplete="off"
            maxLength={200}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              edited("name");
            }}
            onBlur={() => touch("name")}
            aria-required
            aria-invalid={!!errorFor("name")}
            aria-describedby={errorFor("name") ? "np-name-error" : undefined}
            placeholder="e.g. Employee Management System"
            className={`${control} w-full placeholder:text-muted ${invalidCls("name")}`}
          />
          {err("name")}
          {!errorFor("name") && duplicate && (
            <p className="mt-1 text-[13px] text-st-amber-strong">A project called {duplicate.name} already exists. You can still create this one.</p>
          )}
        </div>

        <div>
          <label htmlFor="np-client" className={label}>
            Client <span className="font-normal text-muted">(optional)</span>
          </label>
          <input
            id="np-client"
            autoComplete="off"
            maxLength={120}
            value={client}
            onChange={(e) => {
              setClient(e.target.value);
              edited("client");
            }}
            onBlur={() => touch("client")}
            aria-invalid={!!errorFor("client")}
            aria-describedby={errorFor("client") ? "np-client-error" : undefined}
            placeholder="Enter client name"
            className={`${control} w-full placeholder:text-muted ${invalidCls("client")}`}
          />
          {err("client")}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="np-department" className={label}>
              Domain{req}
            </label>
            <Combobox
              id="np-department"
              value={department}
              onChange={(v) => {
                setDepartment(v);
                edited("department");
              }}
              options={departmentOptions}
              placeholder="Select or type a domain"
              allowCreate
              {...a11y("department")}
            />
            {err("department")}
          </div>
          <div>
            <label htmlFor="np-lead" className={label}>
              Project Lead <span className="font-normal text-muted">(optional)</span>
            </label>
            <Combobox
              id="np-lead"
              value={lead}
              onChange={(v) => {
                setLead(v);
                edited("lead");
              }}
              options={leadOptions}
              placeholder="Select employee"
              clearable
              emptyText={team.length ? "No matching employee" : "Add employees in the Team tab first"}
              {...a11y("lead")}
            />
            {err("lead")}
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="np-start" className={label}>
              Start Date <span className="font-normal text-muted">(optional)</span>
            </label>
            <DateField
              id="np-start"
              value={start}
              onChange={(iso, typed) => {
                setStart(iso);
                setStartTyped(typed);
                edited("start");
              }}
              {...a11y("start")}
            />
            {err("start")}
          </div>
          <div>
            <label htmlFor="np-end" className={label}>
              Deadline <span className="font-normal text-muted">(optional)</span>
            </label>
            <DateField
              id="np-end"
              value={end}
              min={start ? addDaysIso(start, 1) : undefined}
              onChange={(iso, typed) => {
                setEnd(iso);
                setEndTyped(typed);
                edited("end");
              }}
              {...a11y("end")}
            />
            {err("end")}
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="np-status" className={label}>
              Project Status
            </label>
            <select
              id="np-status"
              value={status}
              onChange={(e) => setStatus(e.target.value as ProjectPhase)}
              className={`${control} w-full`}
            >
              {statusOptions.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="np-priority" className={label}>
              Priority
            </label>
            <select
              id="np-priority"
              value={priority}
              onChange={(e) => setPriority(e.target.value as ProjectPriority)}
              className={`${control} w-full`}
            >
              {PROJECT_PRIORITIES.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </div>
        </div>

        <section>
          <h3 id="np-access-title" className="text-[15px] font-semibold">
            {/* Project access */}
          </h3>
          {/* <p className="mt-1 text-sm text-muted">Website link and login for this project. Login details stay hidden until you click the eye button.</p> */}

          <div className="mt-4">
            <label htmlFor="np-accessUrl" className={label}>
              Project URL <span className="font-normal text-muted">(optional)</span>
            </label>
            <input
              id="np-accessUrl"
              type="url"
              inputMode="url"
              autoComplete="off"
              data-lpignore="true"
              data-1p-ignore=""
              data-form-type="other"
              maxLength={500}
              value={accessUrl}
              onChange={(e) => {
                setAccessUrl(e.target.value);
                edited("accessUrl");
              }}
              onBlur={() => touch("accessUrl")}
              aria-invalid={!!errorFor("accessUrl")}
              aria-describedby={errorFor("accessUrl") ? "np-accessUrl-error" : "np-accessUrl-hint"}
              placeholder="https://domain.com"
              className={`${control} w-full placeholder:text-muted ${invalidCls("accessUrl")}`}
            />
            {err("accessUrl")}
            {!errorFor("accessUrl") && (
              <p id="np-accessUrl-hint" className="mt-1.5 text-[13px] text-muted">
                {/* Example: https://domain.com */}
              </p>
            )}
          </div>

          {!canLogin && (
            <p className="mt-3 text-[13px] text-muted">
              Only managers with permission to manage project logins can see or change the username and password.
            </p>
          )}
          {canLogin && (
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="np-accessUsername" className={label}>
                  Username <span className="font-normal text-muted">(optional)</span>
                </label>
                <RevealInput
                  id="np-accessUsername"
                  label="username"
                  show={showUsername}
                  onToggle={() => setShowUsername((v) => !v)}
                  invalid={!!errorFor("accessUsername")}
                  value={accessUsername}
                  disabled={loginState !== "ready"}
                  onChange={(e) => {
                    setAccessUsername(e.target.value);
                    edited("accessUsername");
                  }}
                  onBlur={() => touch("accessUsername")}
                  aria-describedby={errorFor("accessUsername") ? "np-accessUsername-error" : undefined}
                  placeholder={loginState === "loading" ? "Loading..." : "Enter username"}
                />
                {err("accessUsername")}
              </div>
              <div>
                <label htmlFor="np-accessPassword" className={label}>
                  Password <span className="font-normal text-muted">(optional)</span>
                </label>
                <RevealInput
                  id="np-accessPassword"
                  label="password"
                  show={showPassword}
                  onToggle={() => setShowPassword((v) => !v)}
                  invalid={!!errorFor("accessPassword")}
                  value={accessPassword}
                  disabled={loginState !== "ready"}
                  onChange={(e) => {
                    setAccessPassword(e.target.value);
                    edited("accessPassword");
                  }}
                  onBlur={() => touch("accessPassword")}
                  aria-describedby={errorFor("accessPassword") ? "np-accessPassword-error" : undefined}
                  placeholder={loginState === "loading" ? "Loading..." : "Enter password"}
                />
                {err("accessPassword")}
              </div>
            </div>
          )}
          {canLogin && loginState === "error" && (
            <p role="alert" className="mt-3 text-[13px] text-st-amber-strong">
              The saved login could not be loaded, so it is locked and will not be changed. Close and reopen this form to try again.
            </p>
          )}
        </section>

        <div>
          <div className="flex items-baseline justify-between">
            <label htmlFor="np-description" className={label}>
              Description <span className="font-normal text-muted">(optional)</span>
            </label>
            {description.length > DESCRIPTION_MAX * 0.8 && (
              <span className={`text-xs ${description.length > DESCRIPTION_MAX ? "text-st-red-strong" : "text-muted"}`}>
                {description.length}/{DESCRIPTION_MAX}
              </span>
            )}
          </div>
          <textarea
            id="np-description"
            rows={4}
            value={description}
            onChange={(e) => {
              setDescription(e.target.value);
              edited("description");
            }}
            onBlur={() => touch("description")}
            aria-invalid={!!errorFor("description")}
            aria-describedby={errorFor("description") ? "np-description-error" : undefined}
            placeholder="Describe the project objectives and scope..."
            className={`w-full resize-y rounded-lg border border-line bg-surface px-3.5 py-2.5 text-[15px] text-ink outline-none placeholder:text-muted focus:border-st-blue focus:ring-2 focus:ring-st-blue/20 ${invalidCls("description")}`}
          />
          {err("description")}
        </div>

        {serverError && (
          <p role="alert" className="rounded-lg bg-st-red/8 px-3 py-2 text-sm font-medium text-st-red-strong">
            {serverError}
          </p>
        )}
      </form>
      {confirmDelete && project && (
        <ConfirmDialog
          title="Delete project?"
          message={
            <>
              <p>
                <b className="text-ink">{project.name}</b> will be permanently deleted, along with its team list and objectives. This
                cannot be undone.
              </p>
              {openTasks > 0 && (
                <p className="mt-2 text-st-amber-strong">
                  It still has {openTasks} open task{openTasks === 1 ? "" : "s"}. Delete or finish them first, or the delete will be refused.
                </p>
              )}
            </>
          }
          confirmLabel="Delete project"
          busyLabel="Deleting..."
          busy={deleting}
          error={deleteError}
          onConfirm={remove}
          onCancel={closeConfirm}
        />
      )}
    </Modal>
  );
}

function FieldMessage({ id, message }: { id: string; message?: string }) {
  if (!message) return null;
  return (
    <p id={id} className="mt-1 text-[13px] font-medium text-st-red-strong">
      {message}
    </p>
  );
}

/**
 * "All Projects" menu in the project header: search by name and jump straight to another project.
 * Type to filter, arrow keys to move, Enter to open, Escape or a click outside to close.
 */
function ProjectPicker({ currentId, onPick }: { currentId: string; onPick: (id: string) => void }) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  // Lists the open project's own category (live or upcoming).
  const pool = upcomingProjects.some((p) => p.id === currentId) ? upcomingProjects : projects;
  const all = [...pool].sort(byName);
  const q = query.trim().replace(/\s+/g, " ").toLowerCase();
  const matches = q ? all.filter((p) => p.name.toLowerCase().includes(q)) : all;

  // On open: focus the search box and bring the current project into view in the list.
  useEffect(() => {
    if (!open) return;
    searchRef.current?.focus();
    listRef.current?.children[active]?.scrollIntoView({ block: "nearest" });
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the menu opens, not on every highlight move
  }, [open]);

  const toggle = () => {
    if (open) return setOpen(false);
    setQuery("");
    setActive(Math.max(0, all.findIndex((p) => p.id === currentId)));
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };
  const pick = (id: string) => {
    setOpen(false);
    if (id !== currentId) onPick(id);
  };
  const move = (to: number) => {
    const next = (to + matches.length) % Math.max(matches.length, 1);
    setActive(next);
    listRef.current?.children[next]?.scrollIntoView({ block: "nearest" });
  };

  return (
    <div ref={rootRef} className="relative min-w-0 flex-1 sm:w-56 sm:flex-none">
      <button
        ref={triggerRef}
        type="button"
        onClick={toggle}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`${control} flex w-full items-center justify-between gap-2 text-left font-medium`}
      >
        <span className="truncate">All Projects</span>
        <svg viewBox="0 0 20 20" fill="currentColor" className={`h-4 w-4 shrink-0 text-muted transition-transform ${open ? "rotate-180" : ""}`} aria-hidden>
          <path d="M5.2 7.4a.75.75 0 0 1 1.06.04L10 11.4l3.74-3.96a.75.75 0 1 1 1.1 1.02l-4.3 4.55a.75.75 0 0 1-1.1 0l-4.3-4.55a.75.75 0 0 1 .06-1.06Z" />
        </svg>
      </button>
      {open && (
        <div className="absolute left-0 z-30 mt-1 w-[min(20rem,calc(100vw-2rem))] rounded-lg border border-line bg-surface shadow-lg sm:left-auto sm:right-0">
          <div className="border-b border-line p-2">
            <input
              ref={searchRef}
              role="combobox"
              aria-expanded
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={matches[active] ? `${listId}-${active}` : undefined}
              aria-label="Search projects"
              autoComplete="off"
              value={query}
              placeholder="Search projects"
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  move(active + (e.key === "ArrowDown" ? 1 : -1));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  if (matches[active]) pick(matches[active].id);
                } else if (e.key === "Escape") {
                  e.stopPropagation();
                  close();
                } else if (e.key === "Tab") {
                  setOpen(false);
                }
              }}
              className={`${control} w-full placeholder:text-muted`}
            />
          </div>
          <ul ref={listRef} id={listId} role="listbox" aria-label="Projects" className="max-h-72 overflow-y-auto py-1 text-[15px]">
            {matches.map((p, i) => {
              const current = p.id === currentId;
              return (
                <li
                  key={p.id}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={current}
                  onMouseDown={(e) => e.preventDefault()} // keep focus in the search box
                  onMouseEnter={() => setActive(i)}
                  onClick={() => pick(p.id)}
                  className={`flex cursor-pointer items-center justify-between gap-3 px-3.5 py-2 ${
                    i === active ? "bg-track/70" : current ? "bg-accent/10" : ""
                  } ${current ? "font-semibold" : ""}`}
                >
                  <span className="truncate">{p.name}</span>
                  {current && (
                    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 shrink-0 text-st-blue" aria-hidden>
                      <path d="m4.5 10.5 3.5 3.5 7.5-8" />
                    </svg>
                  )}
                </li>
              );
            })}
            {matches.length === 0 && <li className="px-3.5 py-2 text-muted">{all.length ? "No projects match." : "No projects yet."}</li>}
          </ul>
        </div>
      )}
    </div>
  );
}

/* ---------- Project access (compact, in the project header beside the badges) ---------- */

type AccessField = "url" | "username" | "password";
const ACCESS_SERVER_FIELDS: Record<string, AccessField> = { access_url: "url", access_username: "username", access_password: "password" };
const ACCESS_LABELS: Record<AccessField, string> = { url: "URL", username: "Username", password: "Password" };
const PASSWORD_MASK = "••••••••"; // fixed length, so the mask does not reveal the password's length
const accessChip = "inline-flex h-[26px] min-w-0 max-w-full items-center gap-1.5 rounded-full border border-line px-2.5 text-[13px]";
const accessChipLabel = "shrink-0 font-semibold text-muted";
const accessInputWrap =
  "flex h-8 min-w-0 w-full items-center gap-1.5 rounded-lg border bg-surface px-2.5 text-[13px] focus-within:ring-2 sm:w-auto";
const noAutofill = { autoComplete: "off", "data-lpignore": "true", "data-1p-ignore": "", "data-form-type": "other" } as const;

function EyeToggle({ show, onToggle, disabled = false }: { show: boolean; onToggle: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      disabled={disabled}
      aria-label={show ? "Hide password" : "Show password"}
      aria-pressed={show}
      className="-mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-st-blue/40 disabled:opacity-40"
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4" aria-hidden>
        <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
        <circle cx="12" cy="12" r="3" />
        {show && <path d="M4 4l16 16" />}
      </svg>
    </button>
  );
}

/**
 * The selected project's URL, username and password as compact chips in the header, with an inline editor.
 * Saved against this project only (PATCH /projects/<id>/); the server stores the username and password encrypted.
 * The login is read from /projects/<id>/access/ only for managers given the project-login permission (the server
 * enforces it too) and is kept in memory only while this project is open.
 */
function ProjectAccessBar({ p }: { p: Project }) {
  const pid = numericId(p.id);
  const canLogin = !!getSessionUser()?.can_manage_project_access;
  const wantLogin = canLogin && p.hasAccessLogin;
  const [saved, setSaved] = useState<{ username: string; password: string }>({ username: "", password: "" });
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">(wantLogin ? "loading" : "ready");
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({ url: "", username: "", password: "" });
  const [showPassword, setShowPassword] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<AccessField, string>>>({});
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!wantLogin) return;
    let live = true;
    api
      .getProjectAccess(pid)
      .then((login) => {
        if (!live) return;
        setSaved(login);
        setLoadState("ready");
      })
      .catch(() => live && setLoadState("error"));
    return () => {
      live = false;
    };
  }, [pid, wantLogin, attempt]);

  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(""), 2500);
    return () => window.clearTimeout(t);
  }, [notice]);

  const loginReady = canLogin && loadState === "ready";
  const login = loginReady && p.hasAccessLogin ? saved : { username: "", password: "" };
  const isEmpty = !p.accessUrl && !p.hasAccessLogin;
  const loginLocked = !canLogin || loadState !== "ready";
  const loginNote = !canLogin ? "Restricted" : loadState === "loading" ? "Loading..." : loadState === "error" ? "Could not load" : "";
  const restrictedTitle = "Only managers with permission to manage project logins can see or change the username and password.";

  const startEdit = () => {
    setDraft({ url: p.accessUrl, username: login.username, password: login.password });
    setErrors({});
    setFormError("");
    setNotice("");
    setShowPassword(false);
    setEditing(true);
  };

  const cancel = () => {
    setEditing(false);
    setErrors({});
    setFormError("");
    setShowPassword(false);
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const found: Partial<Record<AccessField, string>> = {};
    const urlError = urlProblem(draft.url);
    if (urlError) found.url = urlError;
    if (draft.username.length > ACCESS_CREDENTIAL_MAX) found.username = `Keep the username under ${ACCESS_CREDENTIAL_MAX} characters.`;
    if (draft.password.length > ACCESS_CREDENTIAL_MAX) found.password = `Keep the password under ${ACCESS_CREDENTIAL_MAX} characters.`;
    setErrors(found);
    setFormError("");
    if (Object.keys(found).length) return;

    // Only what changed is sent; the login only when it was loaded and the user may change it.
    const patch: ProjectPatch = {};
    if (draft.url.trim() !== p.accessUrl) patch.access_url = draft.url.trim();
    if (loginReady) {
      if (draft.username !== login.username) patch.access_username = draft.username;
      if (draft.password !== login.password) patch.access_password = draft.password;
    }
    if (!Object.keys(patch).length) return cancel();
    setSaving(true);
    try {
      await mutate(() => api.updateProject(pid, patch), SCOPES.projectEdit);
      if (loginReady) setSaved({ username: draft.username, password: draft.password });
      cancel();
      setNotice("Saved");
    } catch (err) {
      const fields: Partial<Record<AccessField, string>> = {};
      if (err instanceof ApiError) {
        for (const [key, messages] of Object.entries(err.fields)) {
          const field = ACCESS_SERVER_FIELDS[key];
          if (field && messages.length) fields[field] = messages[0];
        }
      }
      setErrors(fields);
      if (!Object.keys(fields).length) setFormError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const set = (field: AccessField) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value;
    setDraft((d) => ({ ...d, [field]: value }));
    if (errors[field]) setErrors((x) => ({ ...x, [field]: "" }));
  };
  const wrapCls = (field: AccessField) =>
    `${accessInputWrap} ${field === "url" ? "sm:w-60" : "sm:w-44"} ${errors[field] ? "border-st-red focus-within:ring-st-red/20" : "border-line focus-within:ring-st-blue/20"}`;
  const problems = (Object.keys(ACCESS_LABELS) as AccessField[]).filter((f) => errors[f]);
  const divider = <span className="mx-0.5 hidden h-5 w-px shrink-0 bg-line sm:block" aria-hidden />;
  const editIcon = (
    <svg viewBox="0 0 20 20" fill="currentColor" className="h-3.5 w-3.5" aria-hidden>
      <path d="M13.6 2.6a2 2 0 0 1 2.8 0l1 1a2 2 0 0 1 0 2.8l-9.3 9.3a1 1 0 0 1-.46.26l-3.9 1a.75.75 0 0 1-.91-.91l1-3.9a1 1 0 0 1 .26-.46l9.5-9.1Z" />
    </svg>
  );

  if (editing) {
    return (
      <>
        {divider}
        <form onSubmit={save} noValidate autoComplete="off" aria-label="Edit access details" className="flex w-full min-w-0 flex-wrap items-center gap-1.5 sm:w-auto">
          <label className={wrapCls("url")}>
            <span className={accessChipLabel}>URL</span>
            <input
              type="url"
              inputMode="url"
              {...noAutofill}
              maxLength={500}
              value={draft.url}
              onChange={set("url")}
              placeholder="https://domain.com"
              aria-invalid={!!errors.url}
              aria-describedby={problems.length ? "pa-errors" : undefined}
              className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted"
              autoFocus
            />
          </label>
          <label className={wrapCls("username")} title={!canLogin ? restrictedTitle : undefined}>
            <span className={accessChipLabel}>Username</span>
            <input
              type="text"
              {...noAutofill}
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              disabled={loginLocked}
              value={loginLocked ? "" : draft.username}
              onChange={set("username")}
              placeholder={loginNote || "Enter username"}
              aria-invalid={!!errors.username}
              aria-describedby={problems.length ? "pa-errors" : undefined}
              className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted disabled:cursor-not-allowed"
            />
          </label>
          <label className={wrapCls("password")} title={!canLogin ? restrictedTitle : undefined}>
            <span className={accessChipLabel}>Password</span>
            {/* A text field masked with CSS, so browsers do not offer to fill or save a login here. */}
            <input
              type="text"
              {...noAutofill}
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              disabled={loginLocked}
              value={loginLocked ? "" : draft.password}
              onChange={set("password")}
              placeholder={loginNote || "Enter password"}
              aria-invalid={!!errors.password}
              aria-describedby={problems.length ? "pa-errors" : undefined}
              className={`min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted disabled:cursor-not-allowed ${showPassword ? "" : "[-webkit-text-security:disc]"}`}
            />
            <EyeToggle show={showPassword} onToggle={() => setShowPassword((v) => !v)} disabled={loginLocked} />
          </label>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex h-8 shrink-0 items-center rounded-lg bg-header px-3 text-[13px] font-semibold text-white hover:opacity-90 disabled:opacity-60 dark:bg-accent dark:text-header"
          >
            {saving && <Spinner />}
            {saving ? "Saving..." : "Save"}
          </button>
          <button type="button" onClick={cancel} disabled={saving} className="h-8 shrink-0 rounded-lg border border-line px-3 text-[13px] font-semibold hover:bg-track/50 disabled:opacity-50">
            Cancel
          </button>
          {(problems.length > 0 || formError) && (
            <p id="pa-errors" role="alert" className="basis-full text-[13px] font-medium text-st-red-strong">
              {problems.map((f) => `${ACCESS_LABELS[f]}: ${errors[f]}`).join(" ") || formError}
            </p>
          )}
        </form>
      </>
    );
  }

  const url = /^https?:\/\//i.test(p.accessUrl) ? p.accessUrl : "";
  const editButton = (
    <button
      type="button"
      onClick={startEdit}
      className={`${accessChip} shrink-0 font-semibold text-ink hover:bg-track/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-st-blue/40 ${isEmpty ? "border-dashed" : ""}`}
    >
      {editIcon}
      {isEmpty ? "Add Access Details" : "Edit Access Details"}
    </button>
  );

  return (
    <>
      {divider}
      {isEmpty ? (
        <span className="text-[13px] text-muted">No access details yet</span>
      ) : (
        <>
          <span className={accessChip} title={p.accessUrl || undefined}>
            <span className={accessChipLabel}>URL</span>
            {url ? (
              <a href={url} target="_blank" rel="noopener noreferrer" className="truncate text-st-blue hover:underline sm:max-w-[16rem]">
                {url.replace(/^https?:\/\//i, "")}
              </a>
            ) : (
              <span className="truncate text-muted">Not added</span>
            )}
          </span>
          <span className={accessChip} title={!canLogin ? restrictedTitle : undefined}>
            <span className={accessChipLabel}>Username</span>
            <span className={`truncate sm:max-w-[12rem] ${loginNote || !login.username ? "text-muted" : "font-mono"}`}>{loginNote || login.username || "Not added"}</span>
          </span>
          <span className={accessChip} title={!canLogin ? restrictedTitle : undefined}>
            <span className={accessChipLabel}>Password</span>
            <span className={`truncate sm:max-w-[12rem] ${loginNote || !login.password ? "text-muted" : "font-mono"}`}>
              {loginNote || (login.password ? (showPassword ? login.password : PASSWORD_MASK) : "Not added")}
            </span>
            {!loginNote && login.password && <EyeToggle show={showPassword} onToggle={() => setShowPassword((v) => !v)} />}
          </span>
          {canLogin && loadState === "error" && (
            <button
              type="button"
              onClick={() => {
                setLoadState("loading");
                setAttempt((n) => n + 1);
              }}
              className="text-[13px] font-semibold text-st-blue underline-offset-2 hover:underline"
            >
              Retry
            </button>
          )}
        </>
      )}
      {editButton}
      <span aria-live="polite" className={notice ? "text-[13px] font-medium text-st-green" : "sr-only"}>
        {notice}
      </span>
    </>
  );
}

function ProjectDetail({
  p,
  now,
  onOpenTask,
  onAddTask,
  onEdit,
  onBack,
  onSwitch,
  onMoveToLive,
}: {
  p: Project;
  now: Date | null;
  onOpenTask: (id: string) => void;
  onAddTask: () => void;
  onEdit: () => void;
  onBack: () => void; // back to the list of all projects
  onSwitch: (id: string) => void; // show another project's details in place
  onMoveToLive: () => void; // upcoming projects only: asks for confirmation first
}) {
  const [objective, setObjective] = useState("");
  const candidates = team.filter((m) => !p.members.some((x) => x.name === m.name));
  const [selectedMemberKey, setSelectedMemberKey] = useState("");
  const [newMember, setNewMember] = useState("");
  const [newRole, setNewRole] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // While dragging the slider or typing a decision, the new value lives here; the server gets it once, on release / blur.
  const [dragProgress, setDragProgress] = useState<number | null>(null);
  const [decisionDraft, setDecisionDraft] = useState<string | null>(null);
  const committing = useRef(false);
  const addingMember = useRef(false); // blocks a second "Add to team" before the first one is answered
  const [memberPending, setMemberPending] = useState(false);
  const latestProgress = useRef<number | null>(null); // newest slider value, readable while a save is running
  const pid = numericId(p.id);
  const feed = useStore().histories[p.id];
  // The history is loaded lazily: only when this project's detail panel is open (first page, then "Load more").
  useEffect(() => {
    void loadProjectHistory(p.id);
  }, [p.id]);

  const progress = dragProgress ?? p.done;
  const live = progress === p.done ? p : { ...p, done: progress };
  const status = projectStatus(live);
  const used = timeUsed(live);
  const openWork = tasks.filter((t) => t.projectId === p.id && t.state !== "done").sort(byDue);
  const memberToAdd = newMember;
  const selectedMember = p.members.find((m) => (m.memberId === undefined ? m.name : String(m.memberId)) === selectedMemberKey);

  /** Send one change to the server, refetch, and show the server's message if it was refused. */
  const run = async (write: () => Promise<unknown>, scope: readonly Scope[] = SCOPES.projectEdit) => {
    setBusy(true);
    setError("");
    try {
      await mutate(write, scope);
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  // A further slider step made while a save is in flight is sent as soon as that save finishes, so no step is lost.
  const commitProgress = async () => {
    if (committing.current || latestProgress.current === null) return;
    committing.current = true;
    let sent = p.progressSet;
    let ok = true;
    while (ok && latestProgress.current !== null && latestProgress.current !== sent) {
      const value = latestProgress.current;
      ok = await run(() => api.updateProject(pid, { progress: value }));
      if (ok) sent = value;
    }
    latestProgress.current = null;
    setDragProgress(null);
    committing.current = false;
  };

  const commitDecision = async () => {
    if (decisionDraft === null || committing.current) return;
    if (decisionDraft.trim() === (p.decision ?? "")) return setDecisionDraft(null);
    committing.current = true;
    if (await run(() => api.setDecision(pid, decisionDraft.trim()), SCOPES.decision)) setDecisionDraft(null);
    committing.current = false;
  };

  return (
    <article className="space-y-5">
      {/* Header, one row: back to the list | project name | switch project | edit. Wraps on narrow screens. */}
      <section className={panel}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md text-sm font-medium text-muted hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-st-blue/40"
          >
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4" aria-hidden>
              <path d="M12.5 4.5 7 10l5.5 5.5" />
            </svg>
            Back to Projects
          </button>
          <span className="hidden h-6 w-px shrink-0 bg-line sm:block" aria-hidden />
          <h2 className="min-w-0 flex-1 basis-full break-words text-2xl font-bold leading-tight tracking-tight sm:basis-0">{p.name}</h2>
          <div className="flex w-full flex-wrap gap-2 sm:w-auto">
            <ProjectPicker currentId={p.id} onPick={onSwitch} />
            <button
              type="button"
              onClick={onEdit}
              className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-lg bg-header px-4 text-[15px] font-semibold text-white hover:opacity-90 dark:bg-accent dark:text-header"
            >
              <svg viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4" aria-hidden>
                <path d="M13.6 2.6a2 2 0 0 1 2.8 0l1 1a2 2 0 0 1 0 2.8l-9.3 9.3a1 1 0 0 1-.46.26l-3.9 1a.75.75 0 0 1-.91-.91l1-3.9a1 1 0 0 1 .26-.46l9.5-9.1Z" />
              </svg>
              Edit Project
            </button>
            {p.category === "upcoming" && (
              <button
                type="button"
                onClick={onMoveToLive}
                className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-lg border border-st-green bg-st-green/10 px-4 text-[15px] font-semibold text-st-green hover:bg-st-green/15"
              >
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4" aria-hidden>
                  <path d="M4 10h11M11 5.5 15.5 10 11 14.5" />
                </svg>
                Move to Live Projects
              </button>
            )}
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {p.category === "upcoming" && <span className={UPCOMING_PILL}>Upcoming</span>}
          <span className="inline-block rounded-full border border-line px-2.5 text-[13px] font-semibold leading-6">{p.phase}</span>
          <StatusBadge status={status} />
          {p.client && <span className="inline-block rounded-full bg-track/70 px-2.5 py-0.5 text-sm text-muted">Client: {p.client}</span>}
          <span className="inline-block rounded-full bg-track/70 px-2.5 py-0.5 text-sm text-muted">{p.department}</span>
          <PriorityPill priority={p.priority} />
          {/* Project URL, username and password, beside the badges (wraps below them on narrow screens). */}
          <ProjectAccessBar p={p} />
        </div>
      </section>

      {error && (
        <p role="alert" className="rounded-lg bg-st-red/8 px-3 py-2 text-sm font-medium text-st-red-strong">
          {error}
        </p>
      )}

      {/* Status, schedule and progress. */}
      <section className={panel}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <h3 className={sectionTitle}>Status and progress</h3>
        <div className="flex flex-wrap gap-3">
          <label className="flex flex-col gap-1 text-sm text-muted">
            Priority
            <select
              value={p.priority}
              disabled={busy}
              onChange={(e) => void run(() => api.updateProject(pid, { priority: e.target.value as ProjectPriority }))}
              className={`${control} w-32`}
            >
              {PROJECT_PRIORITIES.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm text-muted">
            Status
            <select
              value={p.phase}
              disabled={busy}
              onChange={(e) => void run(() => api.updateProject(pid, { phase: e.target.value }))}
              className={`${control} w-40`}
            >
              {PHASES.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
        </div>
      </div>

      <div className="mt-4 rounded-lg bg-track/50 px-4 py-3.5">
        <StatusBadge status={status} />
        <ul className="mt-2 list-disc space-y-0.5 pl-6 text-[15px]">
          {healthPoints(live).map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 desk:grid-cols-6">
        <Tile label="Project lead">
          <select
            value={p.lead}
            disabled={busy}
            onChange={(e) => {
              const next = e.target.value;
              void run(() => api.updateProject(pid, { lead_id: next ? memberId(next) : null }));
            }}
            className={`${control} w-full`}
          >
            <option value="">No lead</option>
            {team.map((m) => (
              <option key={m.name}>{m.name}</option>
            ))}
          </select>
        </Tile>
        <Tile label="Start date">
          <input
            type="date"
            value={p.startDate ?? ""}
            max={p.endDate ? addDaysIso(p.endDate, -1) : undefined}
            onChange={(e) => void run(() => api.updateProject(pid, { start_date: e.target.value || null }))}
            className={`${control} w-full`}
          />
        </Tile>
        <Tile label="Deadline">
          <input
            type="date"
            value={p.endDate ?? ""}
            min={p.startDate ? addDaysIso(p.startDate, 1) : undefined}
            onChange={(e) => void run(() => api.updateProject(pid, { end_date: e.target.value || null }))}
            className={`${control} w-full`}
          />
        </Tile>
        <Tile label="Time left">
          <div className="text-[15px]">{timeLeft(p)}</div>
        </Tile>
        <Tile label="Team size">
          <div className="text-[15px]">{p.members.length} {p.members.length === 1 ? "person" : "people"}</div>
        </Tile>
        <Tile
          label={
            <>
              Progress: <b className="text-st-blue">{progress}%</b>
            </>
          }
        >
          <input
            type="range"
            min={0}
            max={100}
            value={progress}
            aria-label="Progress"
            onChange={(e) => {
              latestProgress.current = Number(e.target.value);
              setDragProgress(latestProgress.current);
            }}
            onPointerUp={() => void commitProgress()}
            onKeyUp={() => void commitProgress()}
            className="mt-1 w-full accent-st-blue"
          />
        </Tile>
      </div>

      <div className="mt-5">
        <ProgressBar done={progress} time={used} status={status} />
        <p className="mt-2 text-muted">Bar: work completed. Tick: where the project should be today.</p>
      </div>

      <label className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="whitespace-nowrap text-[15px] text-muted">Needs your decision</span>
        <input
          value={decisionDraft ?? p.decision ?? ""}
          placeholder="Nothing needed right now"
          onChange={(e) => setDecisionDraft(e.target.value)}
          onBlur={() => void commitDecision()}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              e.currentTarget.blur();
            }
          }}
          className={`${control} min-w-[12rem] flex-1 placeholder:text-muted`}
        />
      </label>
      </section>

      <div className="grid grid-cols-1 items-start gap-5 desk:grid-cols-2">
      <div className="space-y-5">
      {/* Overview: description and objectives. */}
      <section className={panel}>
      <h3 className={sectionTitle}>Description</h3>
      <p className="mt-2 text-[15px] leading-relaxed">{p.description || <span className="text-muted">No description yet.</span>}</p>

      <h3 className={`${sectionTitle} mt-6`}>Key objectives</h3>
      <ul className="mt-2 list-disc space-y-1.5 pl-6 text-[15px]">
        {p.objectives.map((o, i) => (
          <li key={i}>{o}</li>
        ))}
        {p.objectives.length === 0 && <li className="list-none text-muted">No objectives yet.</li>}
      </ul>
      <form
        className="mt-3 flex gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!objective.trim() || busy) return;
          void run(() => api.addObjective(pid, objective.trim()), SCOPES.objective).then((ok) => ok && setObjective(""));
        }}
      >
        <input
          value={objective}
          onChange={(e) => setObjective(e.target.value)}
          placeholder="Add an objective"
          aria-label="New objective"
          className={`${control} min-w-0 flex-1 placeholder:text-muted`}
        />
        <button type="submit" disabled={busy} className={`${outlineBtn} disabled:cursor-not-allowed disabled:opacity-60`}>
          Add
        </button>
      </form>
      </section>

      <section className={panel}>
      <h3 className={sectionTitle}>Team and roles ({p.members.length})</h3>
      <div className="mt-2">
        <select
          value={selectedMemberKey}
          onChange={(e) => setSelectedMemberKey(e.target.value)}
          aria-label="Select team member"
          className={`${control} w-full`}
        >
          <option value="">Select team member</option>
          {p.members.map((m) => (
            <option key={m.memberId ?? m.name} value={m.memberId === undefined ? m.name : String(m.memberId)}>
              {m.name}
            </option>
          ))}
        </select>
        {selectedMember ? (
          <div className="mt-2 flex items-center justify-between gap-4 border-b border-line py-2.5 text-[15px]">
            <span>{selectedMember.name}</span>
            <span className="flex items-center gap-3 text-muted">
              {selectedMember.role}
              {selectedMember.name !== p.lead && (
                <button
                  onClick={() =>
                    void run(() => api.removeProjectMember(pid, selectedMember.memberId ?? memberId(selectedMember.name)), SCOPES.projectMember).then(
                      (ok) => ok && setSelectedMemberKey(""),
                    )
                  }
                  disabled={busy}
                  aria-label={`Remove ${selectedMember.name}`}
                  className="rounded px-1 text-lg leading-none hover:bg-track hover:text-ink"
                >
                  ×
                </button>
              )}
            </span>
          </div>
        ) : (
          <p className="mt-1 text-sm text-muted">
            {p.members.length ? "Choose a team member to view their role." : "No team members yet."}
          </p>
        )}
      </div>
      {candidates.length > 0 && (
        <form
          className="mt-4 flex flex-wrap gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (busy || !memberToAdd || addingMember.current) return;
            addingMember.current = true;
            setMemberPending(true);
            // The server answers with the updated project: show it (team list and Team size) right away.
            const add = async () => applyProject(await api.addProjectMember(pid, { member_id: memberId(memberToAdd), role: newRole.trim() }));
            void run(add, SCOPES.projectMember).then((ok) => {
              addingMember.current = false;
              setMemberPending(false);
              if (ok) {
                setNewMember("");
                setNewRole("");
              }
            });
          }}
        >
          <select value={newMember} onChange={(e) => setNewMember(e.target.value)} aria-label="Employee to add" className={`${control} min-w-[10rem] flex-1`}>
            <option value="">Select employee</option>
            {candidates.map((m) => (
              <option key={m.name} value={m.name}>{m.name}</option>
            ))}
          </select>
          <input
            value={newRole}
            onChange={(e) => setNewRole(e.target.value)}
            placeholder="Role on this project"
            aria-label="Role"
            className={`${control} min-w-[10rem] flex-1 placeholder:text-muted`}
          />
          <button type="submit" disabled={busy || !memberToAdd} aria-busy={memberPending} className={`${outlineBtn} h-10 disabled:cursor-not-allowed disabled:opacity-60`}>
            <span aria-live="polite">{memberPending ? <><Spinner />Adding...</> : "Add to team"}</span>
          </button>
        </form>
      )}
      </section>
      </div>

      <div className="space-y-5">
      {/* Tasks and deadlines. */}
      <section className={panel}>
      <div className="flex items-center justify-between gap-3">
        <h3 className={sectionTitle}>Open work ({openWork.length})</h3>
        <button onClick={onAddTask} className={`${outlineBtn} py-1.5`}>
          Add task
        </button>
      </div>
      <ul className="mt-2 divide-y divide-line border-b border-line">
        {openWork.map((t) => {
          const g = taskGroup(t);
          const tone =
            g === "overdue"
              ? { dot: "bg-st-red", text: "text-st-red-strong" }
              : g === "today"
                ? { dot: "bg-st-orange", text: "text-st-orange-strong" }
                : { dot: "bg-st-blue", text: "text-st-blue" };
          return (
            <li key={t.id}>
              <button onClick={() => onOpenTask(t.id)} className="flex w-full items-center gap-3 py-3 text-left hover:bg-track/30">
                <span className={`mt-2 h-2.5 w-2.5 shrink-0 self-start rounded-full ${tone.dot}`} aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block text-[15px]">{t.title}</span>
                  <span className="text-muted">
                    {t.owner}
                    {t.state === "blocked" && (
                      <>
                        {" · "}
                        <b className="text-ink">Blocked</b>
                        {t.note && `: ${t.note}`}
                      </>
                    )}
                  </span>
                </span>
                <span className={`whitespace-nowrap text-[15px] font-semibold ${tone.text}`}>{dueText(t)}</span>
              </button>
            </li>
          );
        })}
        {openWork.length === 0 && <li className="py-4 text-muted">No open tasks.</li>}
      </ul>
      </section>

      {/* Activity. */}
      <section className={panel}>
      <h3 className={sectionTitle}>History</h3>
      <ul className="mt-1 divide-y divide-line">
        {(!feed || feed.status === "loading") && <li className="py-3 text-muted">Loading history...</li>}
        {feed?.status === "ready" && p.history.length === 0 && <li className="py-3 text-muted">No history yet.</li>}
        {feed?.status === "error" && (
          <li role="alert" className="flex flex-wrap items-center justify-between gap-3 py-3 text-st-red-strong">
            <span>Could not load the history. {feed.error}</span>
            <button
              onClick={() => void loadProjectHistory(p.id)}
              className="rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink hover:bg-track"
            >
              Retry
            </button>
          </li>
        )}
        {p.history.map((h) => (
          <li key={h.id} className="grid grid-cols-1 gap-1 py-3 sm:grid-cols-[8rem_minmax(0,1fr)] sm:gap-4">
            <span className="text-muted" suppressHydrationWarning>
              {now ? agoLabel(minutesBetween(h.createdAt, nowMs())) : ""}
            </span>
            <span className="text-[15px]">{h.text}</span>
          </li>
        ))}
      </ul>
      {feed?.status === "ready" && p.history.length < feed.count && (
        <div className="mt-3">
          {feed.moreError && (
            <p role="alert" className="mb-2 rounded-lg bg-st-red/8 px-3 py-2 text-sm font-medium text-st-red-strong">
              {feed.moreError}
            </p>
          )}
          <button
            onClick={() => void loadMoreProjectHistory(p.id)}
            disabled={feed.moreLoading}
            className="rounded-lg border border-line bg-surface px-3.5 py-1.5 text-sm font-medium shadow-sm hover:bg-track disabled:cursor-wait disabled:opacity-60"
          >
            {feed.moreLoading ? "Loading..." : "Load more"}
          </button>
        </div>
      )}
      </section>
      </div>
      </div>
    </article>
  );
}

/* ---------- View ---------- */

export function ProjectsView({
  onOpen,
  focusId = null,
}: {
  onOpen: (ref: OpenRef) => void;
  focusId?: string | null; // project to select when arriving from another tab
}) {
  const now = useNow();
  const [mode, setMode] = useState<"cards" | "timeline">("cards");
  const [sort, setSort] = useState<Sort>("worked");
  const today = useToday();
  // Re-sorts when tasks or daily summaries reload. Live / Upcoming is shared with the Overview's Daily Work Summary.
  const { projectCategory: category } = useStore();
  const setCategory = setProjectCategory;
  // Live and Upcoming are separate lists, each with its own search and filters.
  const [views, setViews] = useState<Record<ProjectCategory, ListView>>({ live: EMPTY_VIEW, upcoming: EMPTY_VIEW });
  const { filter, phase, query } = views[category];
  const setView = (patch: Partial<ListView>) => setViews((v) => ({ ...v, [category]: { ...v[category], ...patch } }));
  const setFilter = (value: ProjectStatus | "all") => setView({ filter: value });
  const setPhase = (value: ProjectPhase | "all") => setView({ phase: value });
  const [moving, setMoving] = useState<Project | null>(null); // Move to Live Projects confirmation
  const [moveBusy, setMoveBusy] = useState(false);
  const [moveError, setMoveError] = useState("");
  const [selected, setSelected] = useState<string | null>(focusId);
  const [creating, setCreating] = useState(false);
  const [addingTaskFor, setAddingTaskFor] = useState<string | null>(null); // project the New Task dialog was opened for
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [notice, setNotice] = useState("");

  // Card counts follow the Health dropdown, so each card's number is exactly what clicking it shows.
  const source = category === "live" ? projects : upcomingProjects;
  const q = query.trim().replace(/\s+/g, " ").toLowerCase();
  const searched = q ? source.filter((p) => [p.name, p.client, p.department, p.lead].some((s) => s.toLowerCase().includes(q))) : source;
  const healthMatches = searched.filter((p) => filter === "all" || projectStatus(p) === filter);
  // "Most worked today": most people working on it today first, then most tasks today; projects with no work today
  // keep the "needs attention" order below them.
  const worked = sort === "worked" ? workOn(today) : null;
  const byWork = (a: Project, b: Project) => {
    const x = worked?.get(a.id);
    const y = worked?.get(b.id);
    return (y?.people.size ?? 0) - (x?.people.size ?? 0) || (y?.tasks ?? 0) - (x?.tasks ?? 0) || sorters.attention(a, b);
  };
  // Summary cards: the selected category's records as last loaded from the server (refetched after every change).
  const summary = phaseSummary(source, PHASES);
  // A status whose last project moved away loses its card; its filter then falls back to All.
  const activePhase = phase !== "all" && summary.statuses.some((x) => x.phase === phase) ? phase : "all";
  const list = healthMatches.filter((p) => activePhase === "all" || p.phase === activePhase).sort(sort === "worked" ? byWork : sorters[sort]);
  const filtered = filter !== "all" || activePhase !== "all" || !!q;
  const clearFilters = () => setView(EMPTY_VIEW);
  // The chosen project is looked up among all projects (not the filtered list), so a filter can never hide it.
  // No project chosen (or it no longer exists) -> the list of all project cards is shown instead.
  const current = selected === null ? undefined : [...projects, ...upcomingProjects].find((p) => p.id === selected);
  // The New Task dialog belongs to the project it was opened for: showing another project closes it, so its
  // heading, project, employee list and fields can never describe different projects.
  if (addingTaskFor !== null && addingTaskFor !== current?.id) setAddingTaskFor(null);

  const flash = (text: string) => {
    setNotice(text);
    setTimeout(() => setNotice((n) => (n === text ? "" : n)), 4000);
  };

  // Switching between the list and one project replaces the whole page content, so start each at the top.
  const select = (id: string) => {
    // Project data is already loaded, so switching is instant; one removed since the last refresh can't be shown.
    if (![...projects, ...upcomingProjects].some((p) => p.id === id)) return flash("That project is no longer available.");
    setSelected(id);
    window.scrollTo({ top: 0 });
  };
  const backToList = () => {
    // Back to the list the project is in now (e.g. Live after it was moved there).
    if (current) setCategory(current.category);
    setSelected(null);
    window.scrollTo({ top: 0 });
  };

  // The project keeps everything else; both lists, their counts and the dashboard figures are refetched.
  const moveToLive = async () => {
    if (!moving || moveBusy) return;
    setMoveBusy(true);
    setMoveError("");
    try {
      await mutate(() => api.updateProject(numericId(moving.id), { category: "live" }), SCOPES.projectEdit);
      flash(`${moving.name} moved to Live Projects.`);
      setCategory("live");
      setMoving(null);
    } catch (e) {
      setMoveError(errorMessage(e));
    } finally {
      setMoveBusy(false);
    }
  };

  const categoryTab = (value: ProjectCategory, label: string, count: number) => (
    <button
      type="button"
      role="tab"
      aria-selected={category === value}
      onClick={() => setCategory(value)}
      className={`inline-flex h-10 items-center gap-2 rounded-lg px-4 text-[15px] font-semibold transition-colors ${
        category === value ? "bg-header text-white shadow-sm dark:bg-accent dark:text-header" : "text-muted hover:bg-track/60 hover:text-ink"
      }`}
    >
      {label}
      <span
        className={`rounded-full px-2 text-[13px] leading-5 ${category === value ? "bg-white/20 dark:bg-header/15" : "bg-track text-ink"}`}
      >
        {count}
      </span>
    </button>
  );

  const toggleBtn = (m: "cards" | "timeline", label: string) => (
    <button
      onClick={() => setMode(m)}
      aria-pressed={mode === m}
      className={`px-4 py-2 text-[15px] ${
        mode === m ? "bg-header font-medium text-white dark:bg-accent dark:text-header" : "bg-surface text-muted hover:text-ink"
      }`}
    >
      {label}
    </button>
  );

  return (
    <div className="space-y-6">
      {current ? (
        // One project, full width: the list and its filters are hidden until Back to Projects is clicked.
        <ProjectDetail
          key={current.id}
          p={current}
          now={now}
          onOpenTask={(id) => onOpen({ kind: "task", id })}
          onAddTask={() => setAddingTaskFor(current.id)}
          onEdit={() => setEditingProject(current)}
          onBack={backToList}
          onSwitch={select}
          onMoveToLive={() => {
            setMoveError("");
            setMoving(current);
          }}
        />
      ) : (
      <>
      <div role="tablist" aria-label="Project category" className="inline-flex gap-1 rounded-xl border border-line bg-surface p-1 shadow-sm">
        {categoryTab("live", "Live Projects", projects.length)}
        {categoryTab("upcoming", "Upcoming Projects", upcomingProjects.length)}
      </div>
      {/* Title on the left takes the free width; the toolbar stays on one line at the right (it wraps below on small screens). */}
      <div className="flex flex-wrap items-center justify-between gap-4 xl:flex-nowrap">
        <div className="min-w-0 flex-1">
          <h2 className="text-[1.625rem] font-bold leading-tight tracking-tight">{category === "live" ? "Live Projects" : "Upcoming Projects"}</h2>
          <p className="mt-1 text-muted">
            {category === "live"
              ? `${plural(projects.length, "project")} in progress across the company. Select one for the full picture.`
              : `${plural(upcomingProjects.length, "project")} planned. Open one to prepare it, then move it to Live Projects when work starts.`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 xl:shrink-0 xl:flex-nowrap">
          <input
            type="search"
            value={query}
            onChange={(e) => setView({ query: e.target.value })}
            placeholder={category === "live" ? "Search live projects" : "Search upcoming projects"}
            aria-label="Search projects"
            className={`${control} w-full placeholder:text-muted sm:w-56`}
          />
          <select value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Sort" className={`${control} w-52`}>
            {SORTS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
          <select
            value={filter}
            onChange={(e) => setFilter(e.target.value as ProjectStatus | "all")}
            aria-label="Health"
            className={`${control} w-36`}
          >
            {STATUS_FILTERS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
          <div className="flex overflow-hidden rounded-lg border border-line" role="group" aria-label="View">
            {toggleBtn("cards", "Cards")}
            {toggleBtn("timeline", "Timeline")}
          </div>
          <button
            onClick={() => setCreating(true)}
            className="shrink-0 whitespace-nowrap rounded-lg bg-header px-5 py-2 text-[15px] font-semibold text-white hover:opacity-90 dark:bg-accent dark:text-header"
          >
            New project
          </button>
        </div>
      </div>

      <div className="flex flex-wrap gap-3 xl:gap-4" aria-label={`${category === "live" ? "Live" : "Upcoming"} projects by status`}>
        <PhaseCard
          card={{ label: "All Projects", sub: category === "live" ? "Every live project" : "Every upcoming project", bar: "bg-header dark:bg-accent", text: "text-ink" }}
          count={summary.total}
          total
          active={activePhase === "all"}
          onClick={() => setPhase("all")}
        />
        {summary.statuses.map(({ phase: value, count }) => (
          <PhaseCard
            key={value}
            card={phaseLook(value)}
            count={count}
            active={activePhase === value}
            // Clicking the selected card again goes back to all projects.
            onClick={() => setPhase(activePhase === value ? "all" : (value as ProjectPhase))}
          />
        ))}
      </div>
      {filtered && (
        <p className="-mt-3 text-sm text-muted">
          Showing {list.length} of {source.length}
          <button onClick={clearFilters} className="ml-2 font-semibold text-st-blue underline-offset-2 hover:underline">
            Clear filters
          </button>
        </p>
      )}

      {mode === "timeline" ? (
        <Timeline list={list} now={now} onSelect={select} />
      ) : list.length === 0 ? (
        <p className="rounded-xl border border-dashed border-line bg-surface py-12 text-center text-muted">
          {source.length > 0
            ? "No projects match this search or filter."
            : category === "live"
              ? "No live projects yet. Use New project to create one, or move an upcoming project to Live Projects."
              : "No upcoming projects. Use New project to add one."}
        </p>
      ) : (
        <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-2 desk:grid-cols-3">
          {list.map((p) => (
            <ProjectCard key={p.id} p={p} now={now} onSelect={() => select(p.id)} />
          ))}
        </div>
      )}
      </>
      )}

      {notice && (
        <p
          role="status"
          className="fixed bottom-5 left-1/2 z-40 -translate-x-1/2 rounded-lg bg-header px-4 py-2.5 text-sm font-medium text-white shadow-lg dark:bg-accent dark:text-header"
        >
          {notice}
        </p>
      )}
      {editingProject && (
        <ProjectDialog
          project={editingProject}
          onClose={() => setEditingProject(null)}
          onSaved={() => {
            flash("Project updated.");
            setEditingProject(null);
          }}
          onDeleted={() => {
            flash(`${editingProject.name} was deleted.`);
            setEditingProject(null);
            setSelected(null);
          }}
        />
      )}
      {moving && (
        <ConfirmDialog
          title="Move to Live Projects?"
          message={
            <>
              <b className="text-ink">{moving.name}</b> will move from Upcoming Projects to Live Projects and count in the live dashboard figures.
              Its details, team, tasks and access details stay as they are.
            </>
          }
          confirmLabel="Move to Live Projects"
          busyLabel="Moving..."
          busy={moveBusy}
          error={moveError}
          onConfirm={() => void moveToLive()}
          onCancel={() => !moveBusy && setMoving(null)}
        />
      )}
      {creating && (
        <ProjectDialog
          newCategory={category}
          onClose={() => setCreating(false)}
          onSaved={(id) => {
            setCreating(false);
            clearFilters(); // so the list shows it after Back to Projects
            select(id);
          }}
        />
      )}
      {addingTaskFor !== null && current?.id === addingTaskFor && (
        <Modal title={`New task for ${current.name}`} onClose={() => setAddingTaskFor(null)} wide>
          <NewTaskForm
            key={current.id}
            defaultProjectId={current.id}
            onCreated={() => setAddingTaskFor(null)}
            onCancel={() => setAddingTaskFor(null)}
          />
        </Modal>
      )}
    </div>
  );
}
