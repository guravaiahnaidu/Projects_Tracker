from datetime import date

from django.db import IntegrityError, transaction
from django.db.models import Q
from rest_framework.exceptions import NotFound, ValidationError
from rest_framework.response import Response
from rest_framework.views import APIView

from accounts.permissions import AlwaysManager
from activity.services import log
from common.exceptions import Conflict
from common.limits import LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT
from common.params import OFFSET_MAX, parse_id, parse_int
from projects.models import Category
from tasks.models import Task

from .models import DailyUpdate, Feedback, ReviewStatus
from .serializers import DailyUpdateEditSerializer, DailyUpdateWriteSerializer, FeedbackSerializer, update_payload
from .tasklink import tasks_by_key


def _payloads(updates) -> list:
    """Payloads for many updates, fetching all their tasks in one query."""
    updates = list(updates)
    found = tasks_by_key(updates)
    return [update_payload(u, found.get((u.employee_id, u.project_id, u.date), [])) for u in updates]

DUPLICATE_MESSAGE = "An update from this person for this project and day already exists. Edit it instead."
HAS_TASKS_MESSAGE = (
    "This update is built from tasks logged for this person, project and day. "
    "Delete those tasks or change their work date in the Tasks tab first."
)


def _queryset():
    return DailyUpdate.objects.select_related("employee", "project").prefetch_related("feedback")


def get_update(pk, lock=False) -> DailyUpdate:
    qs = DailyUpdate.objects.select_for_update() if lock else _queryset()  # locking must not join the prefetches
    try:
        return qs.get(pk=pk)
    except DailyUpdate.DoesNotExist:
        raise NotFound("Daily update not found.")


def _parse_day(params, name):
    raw = params.get(name)
    if not raw:
        return None
    try:
        return date.fromisoformat(raw)
    except ValueError:
        raise ValidationError({name: f"{name} must be a date (YYYY-MM-DD)."})


class DailyUpdateListView(APIView):
    def get(self, request):
        params = request.query_params
        # ?category=live | upcoming: only summaries on active projects of that category (the Overview shows live
        # work only). Default all: every summary, including those on archived projects (history).
        category = params.get("category", "all")
        scope = Q()
        if category != "all":
            if category not in Category.values:
                raise ValidationError({"category": "category must be all, live or upcoming."})
            scope = Q(project__category=category, project__archived=False)
        qs = _queryset().filter(scope)
        if project := params.get("project"):
            qs = qs.filter(project_id=parse_id(project, "project"))
        if employee := params.get("employee"):
            qs = qs.filter(employee_id=parse_id(employee, "employee"))
        if on := _parse_day(params, "date"):
            qs = qs.filter(date=on)
        review = params.get("review", "all")
        if review != "all":
            if review not in ReviewStatus.values:
                raise ValidationError({"review": "review must be all, new, reviewed or feedback."})
            qs = qs.filter(review_status=review)
        limit = parse_int(params.get("limit", LIST_DEFAULT_LIMIT), "limit", 1, LIST_MAX_LIMIT, f"limit must be between 1 and {LIST_MAX_LIMIT}.")
        offset = parse_int(params.get("offset", 0), "offset", 0, OFFSET_MAX, "offset must be a whole number.")
        q = params.get("q", "").strip().lower()
        if not q:
            total = qs.count()
            rows = _payloads(qs[offset : offset + limit])
        else:
            # Text lives in JSON lists, which SQL LIKE cannot search portably: match in Python, then cut the page.
            matches = [
                r
                for r in _payloads(qs)
                if q in " ".join([r["project_name"], r["employee_name"], r["notes"], *r["completed"], *r["in_progress"], *r["next_steps"], *r["blockers"]]).lower()
            ]
            total = len(matches)
            rows = matches[offset : offset + limit]
        new_count = DailyUpdate.objects.filter(scope, review_status=ReviewStatus.NEW).count()  # same category as the list
        return Response({"results": rows, "count": total, "limit": limit, "offset": offset, "new_count": new_count})

    @transaction.atomic
    def post(self, request):
        ser = DailyUpdateWriteSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        data = ser.validated_data
        if DailyUpdate.objects.filter(employee=data["employee"], project=data["project"], date=data["date"]).exists():
            raise Conflict(DUPLICATE_MESSAGE)
        try:
            with transaction.atomic():
                update = DailyUpdate.objects.create(**data)
        except IntegrityError:  # a concurrent request created the same update between the check and the insert
            raise Conflict(DUPLICATE_MESSAGE)
        log(
            "update.shared",
            "update",
            update.id,
            f"{update.employee.name} shared a daily update on {update.project.name}",
            project=update.project,
        )
        return Response(update_payload(get_update(update.pk)), status=201)


class DailyUpdateDetailView(APIView):
    def get(self, request, pk):
        return Response(update_payload(get_update(pk)))

    @transaction.atomic
    def patch(self, request, pk):
        update = get_update(pk, lock=True)
        ser = DailyUpdateEditSerializer(update, data=request.data, partial=True)
        ser.is_valid(raise_exception=True)
        data = dict(ser.validated_data)
        # Marking as reviewed only moves New -> Reviewed; later states are never downgraded.
        if data.pop("review_status", None) == ReviewStatus.REVIEWED and update.review_status == ReviewStatus.NEW:
            update.review_status = ReviewStatus.REVIEWED
        changed = [field for field, value in data.items() if getattr(update, field) != value]
        for field, value in data.items():
            setattr(update, field, value)
        update.save()
        if changed:
            log(
                "update.edited",
                "update",
                update.id,
                f"You edited {update.employee.name}'s daily update for {update.project.name}",
                project=update.project,
                fields=changed,
            )
        return Response(update_payload(get_update(pk)))

    @transaction.atomic
    def delete(self, request, pk):
        update = get_update(pk, lock=True)
        # Logged tasks would recreate it at once (see tasklink.sync); they have to be removed or moved first.
        if Task.objects.filter(owner_id=update.employee_id, project_id=update.project_id, work_date=update.date).exists():
            raise Conflict(HAS_TASKS_MESSAGE)
        name, project, day = update.employee.name, update.project, update.date
        update_id = update.id
        update.delete()  # its feedback goes with it; its history is purged (activity.signals)
        log("update.deleted", "update", update_id, f"You deleted {name}'s daily update for {project.name} ({day:%d %b %Y})", project=project)
        return Response(status=204)


class DailyUpdateFeedbackView(APIView):
    @transaction.atomic
    def post(self, request, pk):
        update = get_update(pk, lock=True)
        ser = FeedbackSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        data = ser.validated_data
        Feedback.objects.create(
            update=update,
            type=data["type"],
            content=data["content"],
        )
        update.review_status = ReviewStatus.FEEDBACK
        update.save()
        log(
            "update.feedback",
            "update",
            update.id,
            f"You gave feedback on {update.employee.name}'s update for {update.project.name}",
            project=update.project,
        )
        return Response(update_payload(get_update(pk)), status=201)


def _feedback_of(update: DailyUpdate, feedback_id) -> Feedback:
    """The feedback entry, only if it belongs to this update (another update's entry is a 404)."""
    try:
        return Feedback.objects.select_for_update().get(pk=feedback_id, update=update)
    except Feedback.DoesNotExist:
        raise NotFound("Feedback not found.")


class DailyUpdateFeedbackDetailView(APIView):
    """Edit or delete one feedback entry. Always needs a signed-in manager or admin (employees have no login)."""

    permission_classes = [AlwaysManager]

    @transaction.atomic
    def patch(self, request, pk, feedback_id):
        update = get_update(pk, lock=True)
        feedback = _feedback_of(update, feedback_id)
        ser = FeedbackSerializer(data=request.data, partial=True)
        ser.is_valid(raise_exception=True)
        changed = [f for f, v in ser.validated_data.items() if getattr(feedback, f) != v]
        if changed:
            # Only the type and text change; the author and the time it was given are kept.
            for field in changed:
                setattr(feedback, field, ser.validated_data[field])
            feedback.save(update_fields=changed)
            log(
                "update.feedback_edited",
                "update",
                update.id,
                f"You edited feedback on {update.employee.name}'s update for {update.project.name}",
                project=update.project,
                feedback_id=feedback.id,
            )
        return Response(update_payload(get_update(pk)))

    @transaction.atomic
    def delete(self, request, pk, feedback_id):
        update = get_update(pk, lock=True)
        _feedback_of(update, feedback_id).delete()
        # With no feedback left the update is back to "Reviewed" (it was opened when the feedback was given).
        if update.review_status == ReviewStatus.FEEDBACK and not update.feedback.exists():
            update.review_status = ReviewStatus.REVIEWED
            update.save(update_fields=["review_status", "updated_at"])
        log(
            "update.feedback_deleted",
            "update",
            update.id,
            f"You deleted feedback on {update.employee.name}'s update for {update.project.name}",
            project=update.project,
        )
        return Response(update_payload(get_update(pk)))
