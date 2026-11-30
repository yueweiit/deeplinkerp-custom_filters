"""Permission-checked Item creation with a transactional request receipt."""

import hashlib
import json
import re

import frappe
from frappe import _
from frappe.model import data_fieldtypes, get_permitted_fields

REQUEST_DOCTYPE = "Item Entry Request"


class ItemEntryConflict(frappe.ValidationError):
	pass


def _payload(values):
	try:
		values = frappe.parse_json(values) if isinstance(values, str) else values
	except (TypeError, ValueError):
		frappe.throw(_("Invalid item entry values."))
	if not isinstance(values, dict) or len(values) > 200:
		frappe.throw(_("Invalid item entry values."))
	if any(not isinstance(key, str) or not isinstance(value, (str, int, float, bool, type(None))) for key, value in values.items()):
		frappe.throw(_("Item entry accepts scalar field values only."))
	try:
		encoded = json.dumps(values, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
	except (TypeError, ValueError):
		frappe.throw(_("Invalid item entry values."))
	if len(encoded.encode()) > 100_000:
		frappe.throw(_("Item entry values are too large."))
	return values, hashlib.sha256(encoded.encode()).hexdigest()


def _replay(operation, digest):
	if operation.owner != frappe.session.user or operation.request_hash != digest:
		frappe.throw(_("This save request was already used for different values."), ItemEntryConflict)
	if not operation.item_name or not frappe.db.exists("Item", operation.item_name):
		frappe.throw(_("The saved item no longer exists. This request cannot be repeated."), ItemEntryConflict)
	doc = frappe.get_doc("Item", operation.item_name)
	doc.check_permission("read")
	doc.apply_fieldlevel_read_permissions()
	return {"status": "saved", "doc": doc.as_dict(), "replayed": True}


def _create(values, request_id):
	frappe.has_permission("Item", "create", throw=True)
	if not isinstance(request_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{20,80}", request_id):
		frappe.throw(_("Invalid item entry request identifier."))
	values, digest = _payload(values)
	name = hashlib.sha256(f"{frappe.session.user}:{request_id}".encode()).hexdigest()
	if frappe.db.exists(REQUEST_DOCTYPE, name):
		return _replay(frappe.get_doc(REQUEST_DOCTYPE, name), digest)

	meta = frappe.get_meta("Item")
	permitted = set(get_permitted_fields("Item", permission_type="write"))
	allowed = {
		field.fieldname for field in meta.fields
		if (field.reqd or field.allow_in_quick_entry)
		and field.fieldtype in data_fieldtypes
		and not (field.hidden or field.read_only or field.is_virtual)
		# Level-zero values belong to the permitted create operation. Only
		# higher field levels require a separate write permission.
		and (not field.permlevel or field.fieldname in permitted)
	}
	if set(values) - allowed:
		frappe.throw(_("Some fields are no longer available for item quick entry. Refresh the page."))

	operation = frappe.get_doc({
		"doctype": REQUEST_DOCTYPE, "name": name, "request_hash": digest,
	})
	try:
		# Only this internal receipt bypasses its own create permission. The Item
		# itself always uses native insert permissions, links and business checks.
		operation.insert(ignore_permissions=True)
	except frappe.DuplicateEntryError:
		# A concurrent request with the same key committed while this insert
		# waited on its primary key. End the snapshot before reading its receipt.
		frappe.db.rollback()
		return _replay(frappe.get_doc(REQUEST_DOCTYPE, name), digest)

	doc = frappe.new_doc("Item")
	doc.update(values)
	doc.insert()
	operation.db_set("item_name", doc.name, update_modified=False)
	# The normal HTTP transaction commits Item and receipt together. No explicit
	# commit here: failed validation or a request rollback must remove both.
	return {"status": "saved", "doc": doc.as_dict(), "replayed": False}


@frappe.whitelist(methods=["POST"])
def create_item(values, request_id):
	"""Save one row; a confirmed failure can be edited, an unknown result retried."""
	message_count = len(frappe.local.message_log or [])
	try:
		return _create(values, request_id)
	except (frappe.ValidationError, frappe.PermissionError, frappe.DuplicateEntryError) as error:
		frappe.db.rollback()
		message = str(error)
		for entry in (frappe.local.message_log or [])[message_count:]:
			if isinstance(entry, dict) and entry.get("message"):
				message = entry["message"]
		return {
			"status": "blocked" if isinstance(error, (ItemEntryConflict, frappe.PermissionError)) else "failed",
			"message": message or _("Item could not be saved."), "error_type": type(error).__name__,
		}
	except Exception:
		frappe.db.rollback()
		raise
	finally:
		# Row errors are rendered beside that row, not as one modal per record.
		frappe.local.message_log = (frappe.local.message_log or [])[:message_count]
