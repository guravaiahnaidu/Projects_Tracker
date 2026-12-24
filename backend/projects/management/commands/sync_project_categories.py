"""Bring the project list in line with the approved Live (22) and Upcoming (26) lists. Dry run unless --apply.

    python manage.py sync_project_categories                 # report + preview, nothing is saved
    python manage.py sync_project_categories --apply         # backup, apply, verify

What it does (safe to run any number of times; a second run changes nothing):
1. Checks that the project migrations (archived flag, statuses, category) are applied; stops if not.
2. Reports every project record: id, name, category, archived, status, progress.
3. Matches each listed name to an existing record (any spelling in ALIASES, case and spacing ignored, archived
   records included), so existing projects are reused, never duplicated.
4. Plans, per record: rename to the listed spelling, un-archive, set the category. Status, progress, priority,
   dates, lead, team, tasks, daily summaries and access details are never changed.
5. Creates only listed projects that exist nowhere (Planning, Medium, no lead or dates: nothing invented).
6. Archives (never deletes) active projects that are on neither list, and extra copies of a listed name.
7. With --apply: writes a JSON backup of every project record first, applies everything in one transaction,
   logs each change in the activity history, then verifies the counts from the database.
"""

import json
from datetime import datetime
from pathlib import Path

from django.conf import settings
from django.core import serializers
from django.core.management.base import BaseCommand, CommandError
from django.db import connection, transaction
from django.db.migrations.executor import MigrationExecutor

from activity.services import log
from projects.models import Category, Phase, Project

LIVE = [
    "Sai Balaji Aira HRMS Mobile App",
    "Sai Balaji Aira HRMS AI",
    "Sai Balaji HRMS Web and App",
    "Sai Balaji Website",
    "Odoo Implementation",
    "POS",
    "BelMav",
    "Pricing Tool",
    "Career Buddy iOS Deployment",
    "Royal HRMS iOS Deployment",
    "Royal HRMS",
    "Career Buddy",
    "Patil Group",
    "Belnova Web and Mobile",
    "NFC",
    "Sria Aira HRMS Mobile",
    "IVAR",
    "Project Budgeting Tool",
    "Geofencing Mobile App",
    "Eskoolia",
    "NxERP",
    "Aira Payroll Frappev",
]

UPCOMING = [
    "Agriculture BOT",
    "AIRA - HRMS",
    "Asset Management",
    "Auto Extraction",
    "Cashora",
    "Ecommerce",
    "Eskoolia - Mobile",
    "HRMS - Mobile",
    "HRMS BOT",
    "LLM",
    "NxGen Tech Academy",
    "NxGen Tech Bot",
    "NxSys Digital",
    "Rakesh - Expense Management",
    "Social Media Hub",
    "Sri Grand Farmhouse",
    "7 Hills",
    "Eskoolia Bot",
    "Learning Portal",
    "Resume Management System",
    "Rise Sports Arena Website",
    "Saras Resorts",
    "Social Media Hub Mobile",
    "Sria Website",
    "Sria Website Bot",
    "Ticketing Tool",
]

# Earlier name -> listed name (the same project under an older spelling). Case and spacing never matter.
ALIASES = {
    "Royal - HRMS": "Royal HRMS",
    "NFC Cards Project": "NFC",
    "Project Tracking & Budgeting": "Project Budgeting Tool",
    "Sria Website (Company Website)": "Sria Website",
}

REQUIRED_MIGRATIONS = {"0010_project_archived", "0011_new_project_statuses", "0012_project_category"}


def key(name: str) -> str:
    return " ".join(name.split()).casefold()


class Command(BaseCommand):
    help = "Report and fix Live / Upcoming project categories (dry run unless --apply)."

    def add_arguments(self, parser):
        parser.add_argument("--apply", action="store_true", help="Back up the project records, then save the changes.")
        parser.add_argument(
            "--backup-dir", default=str(settings.BASE_DIR), help="Folder for the JSON backup written by --apply (default: backend/)."
        )

    def handle(self, *args, apply=False, backup_dir=None, **options):
        listed = [(n, Category.LIVE) for n in LIVE] + [(n, Category.UPCOMING) for n in UPCOMING]
        assert len(LIVE) == 22 and len(UPCOMING) == 26 and len({key(n) for n, _ in listed}) == 48, "lists must hold 48 distinct names"

        self._check_migrations()
        self._report()
        plan = self._plan(listed)
        self._show(plan)

        if not plan["changes"] and not plan["create"]:
            self.stdout.write(self.style.SUCCESS("Nothing to change: the project list already matches."))
            self._verify()
            return
        if not apply:
            self.stdout.write(self.style.WARNING("\nDry run: nothing was saved. Run again with --apply to back up and apply."))
            return

        backup = self._backup(Path(backup_dir))
        self.stdout.write(f"\nBackup of all project records written to {backup}")
        with transaction.atomic():
            self._apply(plan)
        self.stdout.write(self.style.SUCCESS("Changes saved."))
        self._verify()

    # --- steps ---

    def _check_migrations(self):
        executor = MigrationExecutor(connection)
        applied = {name for app, name in executor.loader.applied_migrations if app == "projects"}
        missing = sorted(REQUIRED_MIGRATIONS - applied)
        db = connection.settings_dict
        self.stdout.write(f"Database: {db['ENGINE'].rsplit('.', 1)[-1]} / {db['NAME']}")
        if missing:
            raise CommandError(f"Project migrations not applied: {', '.join(missing)}. Run `python manage.py migrate` first.")
        self.stdout.write("Migrations: projects 0010, 0011, 0012 applied.")

    def _report(self):
        rows = list(Project.all_objects.order_by("id"))
        self.stdout.write(f"\nCurrent project records ({len(rows)}):")
        self.stdout.write(f"  {'id':>4}  {'category':<9} {'state':<8} {'status':<24} {'prog':>4}  name")
        for p in rows:
            state = "archived" if p.archived else "active"
            self.stdout.write(f"  {p.id:>4}  {p.category:<9} {state:<8} {p.phase:<24} {p.progress:>3}%  {p.name}")
        self.stdout.write(
            f"Now: live {self._count(Category.LIVE)}, upcoming {self._count(Category.UPCOMING)}, archived "
            f"{Project.all_objects.filter(archived=True).count()}"
        )

    def _plan(self, listed):
        wanted = {key(n): (n, cat) for n, cat in listed}
        aliases = {key(old): key(new) for old, new in ALIASES.items()}
        # Active records first, then oldest first: the record kept for a name is the active, oldest one.
        records = list(Project.all_objects.order_by("archived", "id"))
        chosen, extra_copies = {}, []
        for p in records:
            k = key(p.name)
            k = k if k in wanted else aliases.get(k, k)
            if k not in wanted:
                continue
            if k in chosen:
                if not p.archived:
                    extra_copies.append(p)
                continue
            chosen[k] = p

        changes, create = [], []
        for k, (name, cat) in wanted.items():
            p = chosen.get(k)
            if p is None:
                create.append((name, cat))
                continue
            fields = {}
            if p.name != name:
                fields["name"] = name
            if p.archived:
                fields["archived"] = False
            if p.category != cat:
                fields["category"] = cat
            if fields:
                changes.append((p, fields))
        chosen_ids = {p.id for p in chosen.values()}
        unlisted = [p for p in records if not p.archived and p.id not in chosen_ids]
        for p in unlisted:
            why = "extra copy of a listed name" if p in extra_copies else "not on either list"
            changes.append((p, {"archived": True, "_why": why}))
        return {"changes": changes, "create": create}

    def _show(self, plan):
        self.stdout.write("\nPlanned changes:")
        if not plan["changes"] and not plan["create"]:
            self.stdout.write("  none")
        for p, fields in plan["changes"]:
            parts = []
            if "name" in fields:
                parts.append(f"rename to '{fields['name']}'")
            if fields.get("archived") is False:
                parts.append("un-archive")
            if "category" in fields:
                parts.append(f"move to {Category(fields['category']).label}")
            if fields.get("archived") is True:
                parts.append(f"archive ({fields['_why']})")
            self.stdout.write(f"  #{p.id:<4} {p.name}: {', '.join(parts)}  [status {p.phase}, progress {p.progress}% kept]")
        for name, cat in plan["create"]:
            self.stdout.write(f"  new   {name}: create in {Category(cat).label} (Planning, no lead or dates)")
        live, upcoming = self._expected(plan)
        self.stdout.write(f"After: live {live}, upcoming {upcoming}, total {live + upcoming}")

    def _expected(self, plan):
        state = {p.id: (p.archived, p.category) for p in Project.all_objects.all()}
        for p, fields in plan["changes"]:
            archived, cat = state[p.id]
            state[p.id] = (fields.get("archived", archived), fields.get("category", cat))
        live = sum(1 for a, c in state.values() if not a and c == Category.LIVE)
        upcoming = sum(1 for a, c in state.values() if not a and c == Category.UPCOMING)
        for _, cat in plan["create"]:
            live, upcoming = (live + 1, upcoming) if cat == Category.LIVE else (live, upcoming + 1)
        return live, upcoming

    def _backup(self, folder: Path) -> Path:
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / f"projects-backup-{datetime.now():%Y%m%d-%H%M%S}.json"
        data = serializers.serialize("json", Project.all_objects.order_by("id"))
        path.write_text(json.dumps(json.loads(data), indent=1), encoding="utf-8")
        return path

    def _apply(self, plan):
        for p, fields in plan["changes"]:
            old_name = p.name
            changed = []
            if "name" in fields:
                p.name = fields["name"]
                changed.append("name")
            if "archived" in fields:
                p.archived = fields["archived"]
                changed.append("archived")
            if "category" in fields:
                p.category = fields["category"]
                changed.append("category")
            p.save(update_fields=[*changed, "updated_at"])
            if "name" in fields:
                log("project.renamed", "project", p.id, f"You renamed {old_name} to {p.name}", project=p)
            if "category" in fields:
                log("project.category", "project", p.id, f"You moved {p.name} to {Category(p.category).label} Projects", project=p)
            if fields.get("archived") is True:
                log("project.archived", "project", p.id, f"You archived {p.name}", project=p)
            self.stdout.write(f"  updated #{p.id} {p.name}")
        for name, cat in plan["create"]:
            p = Project.objects.create(name=name, category=cat, phase=Phase.PLANNING, progress=0)
            log("project.created", "project", p.id, f"You created {name} in {Category(cat).label} Projects", project=p)
            self.stdout.write(f"  created #{p.id} {name}")

    def _verify(self):
        live, upcoming = self._count(Category.LIVE), self._count(Category.UPCOMING)
        names = [key(n) for n in Project.objects.values_list("name", flat=True)]
        duplicates = len(names) - len(set(names))
        ok = live == len(LIVE) and upcoming == len(UPCOMING) and duplicates == 0
        style = self.style.SUCCESS if ok else self.style.ERROR
        self.stdout.write(style(f"Verified from the database: live {live}, upcoming {upcoming}, total {live + upcoming}, duplicate names {duplicates}"))
        if not ok:
            raise CommandError("Counts do not match the approved lists; see the report above.")

    @staticmethod
    def _count(category):
        # The same filter as GET /api/projects/?category=... (active projects of that category).
        return Project.objects.filter(category=category).count()
