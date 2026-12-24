"""Replace the active project listing with the approved list of 22 projects (December 2026).

Safe to run more than once. Nothing is deleted:
- an active project whose name is already on the list is kept as it is;
- RENAMES map an earlier name to its new name, keeping the project's id, team, tasks and history;
- every other listed name is created as a new, empty project (API defaults: Planning, Medium, no lead or dates);
- every other live project is archived (hidden from the listing, history kept); upcoming projects are left alone.

    python manage.py replace_project_listing --dry-run
    python manage.py replace_project_listing
"""

from django.core.management.base import BaseCommand
from django.db import transaction

from activity.services import log
from projects.models import Category, Phase, Project

PROJECTS = [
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

# Earlier name -> new name (approved).
RENAMES = {
    "Royal - HRMS": "Royal HRMS",
    "NFC Cards Project": "NFC",
    "Project Tracking & Budgeting": "Project Budgeting Tool",
}


def _key(name: str) -> str:
    return " ".join(name.split()).casefold()


class Command(BaseCommand):
    help = "Replace the active project listing with the approved 22 projects (archives the rest, deletes nothing)."

    def add_arguments(self, parser):
        parser.add_argument("--dry-run", action="store_true", help="Show what would change without saving.")

    def handle(self, *args, dry_run=False, **options):
        assert len(PROJECTS) == len({_key(n) for n in PROJECTS}) == 22, "PROJECTS must hold 22 distinct names"
        with transaction.atomic():
            self._apply()
            if dry_run:
                transaction.set_rollback(True)
                self.stdout.write(self.style.WARNING("Dry run: nothing was saved."))

    def _apply(self):
        wanted = {_key(n): n for n in PROJECTS}
        renames = {_key(old): new for old, new in RENAMES.items()}
        active = list(Project.objects.filter(category=Category.LIVE).order_by("id"))  # upcoming projects are not touched
        kept = set()  # keys of listed names that now have an active project
        kept_ids = set()  # those projects (a second project with the same name is archived, not kept)

        for project in active:
            key = _key(project.name)
            if key in wanted and key not in kept:
                kept.add(key)
                kept_ids.add(project.id)
                self.stdout.write(f"keep     #{project.id} {project.name}")
            elif key in renames and _key(renames[key]) not in kept:
                old, project.name = project.name, renames[key]
                project.save(update_fields=["name", "updated_at"])
                kept.add(_key(project.name))
                kept_ids.add(project.id)
                log("project.updated", "project", project.id, f"You renamed {old} to {project.name}", project=project)
                self.stdout.write(f"rename   #{project.id} {old} -> {project.name}")

        for project in active:
            if project.id in kept_ids:
                continue
            project.archived = True
            project.save(update_fields=["archived", "updated_at"])
            log("project.archived", "project", project.id, f"You archived {project.name}", project=project)
            self.stdout.write(f"archive  #{project.id} {project.name}")

        for name in PROJECTS:
            if _key(name) in kept:
                continue
            project = Project.objects.create(name=name, phase=Phase.PLANNING, progress=0)
            kept.add(_key(name))
            log("project.created", "project", project.id, f"You created {project.name}", project=project)
            self.stdout.write(f"create   #{project.id} {project.name}")

        count = Project.objects.filter(category=Category.LIVE).count()
        self.stdout.write(self.style.SUCCESS(f"Active projects: {count}"))
        if count != len(PROJECTS):
            raise RuntimeError(f"Expected {len(PROJECTS)} active projects, found {count}; rolled back.")
