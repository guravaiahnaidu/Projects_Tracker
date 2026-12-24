"""Put the approved 26 upcoming projects in the Upcoming Projects category (December 2026).

Safe to run more than once. No duplicates and nothing deleted:
- a project that already exists under the listed name or an earlier spelling (ALIASES) is reused, archived or not,
  keeping its id, team, daily summaries and history; it is un-archived, put in Upcoming and given the listed name;
- an upcoming project that was not in Upcoming yet starts at Planning (nothing else about it is changed);
- a listed name that does not exist anywhere is created as a new, empty upcoming project (Planning, Medium);
- live projects are never touched: a listed name that is already a live project is reported and skipped.

    python manage.py add_upcoming_projects --dry-run
    python manage.py add_upcoming_projects
"""

from django.core.management.base import BaseCommand
from django.db import transaction

from activity.services import log
from projects.models import Category, Phase, Project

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

# Earlier name -> listed name (same project, different spelling).
ALIASES = {
    "Sria Website (Company Website)": "Sria Website",
}


def _key(name: str) -> str:
    return " ".join(name.split()).casefold()


class Command(BaseCommand):
    help = "Put the approved 26 projects in Upcoming Projects, reusing existing records (no duplicates, nothing deleted)."

    def add_arguments(self, parser):
        parser.add_argument("--dry-run", action="store_true", help="Show what would change without saving.")

    def handle(self, *args, dry_run=False, **options):
        assert len(UPCOMING) == len({_key(n) for n in UPCOMING}) == 26, "UPCOMING must hold 26 distinct names"
        with transaction.atomic():
            self._apply()
            if dry_run:
                transaction.set_rollback(True)
                self.stdout.write(self.style.WARNING("Dry run: nothing was saved."))

    def _apply(self):
        wanted = {_key(n): n for n in UPCOMING}
        aliases = {_key(old): new for old, new in ALIASES.items()}
        found: dict[str, Project] = {}  # listed key -> the one project used for it
        # Live (active) projects first, so a live one is never shadowed by an archived copy; then oldest first.
        for project in Project.all_objects.order_by("archived", "id"):
            key = _key(project.name)
            key = key if key in wanted else _key(aliases.get(key, ""))
            if key in wanted and key not in found:
                found[key] = project

        for key, name in wanted.items():
            project = found.get(key)
            if project is None:
                project = Project.objects.create(name=name, category=Category.UPCOMING, phase=Phase.PLANNING, progress=0)
                log("project.created", "project", project.id, f"You created {name} in Upcoming Projects", project=project)
                self.stdout.write(f"create   #{project.id} {name}")
                continue
            if not project.archived and project.category == Category.LIVE:
                self.stdout.write(self.style.WARNING(f"skip     #{project.id} {project.name} is a live project"))
                continue
            changes, events = [], []
            if project.name != name:
                events.append(("project.renamed", f"You renamed {project.name} to {name}"))
                project.name = name
                changes.append("name")
            if project.archived:
                project.archived = False
                changes.append("archived")
            if project.category != Category.UPCOMING:
                project.category = Category.UPCOMING
                changes.append("category")
                events.append(("project.category", f"You moved {name} to Upcoming Projects"))
                if project.phase != Phase.PLANNING:
                    events.append(("project.phase", f"You changed {name} from {project.phase} to {Phase.PLANNING}"))
                    project.phase = Phase.PLANNING
                    changes.append("phase")
            if not changes:
                self.stdout.write(f"ok       #{project.id} {name}")
                continue
            project.save(update_fields=[*changes, "updated_at"])
            for action, text in events:
                log(action, "project", project.id, text, project=project)
            self.stdout.write(f"upcoming #{project.id} {name} ({', '.join(changes)})")

        live = Project.objects.filter(category=Category.LIVE).count()
        upcoming = Project.objects.filter(category=Category.UPCOMING).count()
        self.stdout.write(self.style.SUCCESS(f"Live projects: {live}  Upcoming projects: {upcoming}"))
