"""Seed Item quick-entry metadata once, preserving later administrator changes."""

import frappe
from frappe.custom.doctype.property_setter.property_setter import make_property_setter
from frappe.utils import cint

PATCH = "custom_filters.patches.v0_0_1.configure_item_quick_entry"
DEFAULT_FIELDS = (
	"item_code",
	"item_name",
	"item_group",
	"stock_uom",
	"valuation_method",
	"valuation_rate",
	"custom_dpci",
	"custom_external_code",
	"custom_sku",
	"custom_specifications",
	"custom_short_name",
	"custom_mnemonic_code",
)
OPTIONAL_FIELDS = ("is_stock_item", "is_fixed_asset", "asset_category")


def configure_defaults():
	"""Set initial visibility without adding fields or changing business defaults."""
	meta = frappe.get_meta("Item")
	updated = []
	for fieldname, enabled in [
		*((fieldname, 1) for fieldname in DEFAULT_FIELDS),
		*((fieldname, 0) for fieldname in OPTIONAL_FIELDS),
	]:
		field = meta.get_field(fieldname)
		if not field or field.reqd or cint(field.allow_in_quick_entry) == enabled:
			continue
		if frappe.db.exists(
			"Property Setter",
			{"doc_type": "Item", "field_name": fieldname, "property": "allow_in_quick_entry"},
		):
			continue
		if field.get("is_custom_field") and not field.get("is_system_generated"):
			# Customize Form edits these records directly. A Property Setter here
			# would override the administrator's later visibility changes.
			frappe.db.set_value(
				"Custom Field", {"dt": "Item", "fieldname": fieldname}, "allow_in_quick_entry", enabled
			)
		else:
			make_property_setter("Item", fieldname, "allow_in_quick_entry", enabled, "Check")
		updated.append(fieldname)
	if updated:
		frappe.clear_cache(doctype="Item")
	return updated


def after_install():
	"""Initialize installs even when the installer already completed all patches."""
	if frappe.db.exists("DocType", "Item"):
		from frappe.modules.patch_handler import executed, update_patch_log

		# install_app marks patches complete before calling this hook. Run the
		# initializer directly; migrations still use the normal Patch Log guard.
		configure_defaults()
		if not executed(PATCH):
			update_patch_log(PATCH)
