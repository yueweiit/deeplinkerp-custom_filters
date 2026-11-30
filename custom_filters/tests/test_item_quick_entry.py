import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import frappe

from custom_filters import item_quick_entry


def field(name, **values):
	return frappe._dict(fieldname=name, reqd=0, allow_in_quick_entry=0, **values)


class TestItemQuickEntryDefaults(unittest.TestCase):
	def configure(self, fields, explicit=()):
		fake = Mock()
		fake.get_meta.return_value = SimpleNamespace(get_field=fields.get)
		fake.db.exists.side_effect = lambda doctype, filters: filters["field_name"] in explicit
		with patch.object(item_quick_entry, "frappe", fake), patch.object(
			item_quick_entry, "make_property_setter"
		) as setter:
			result = item_quick_entry.configure_defaults()
		return fake, setter, result

	def test_existing_custom_fields_are_updated_directly_for_native_customize_form(self):
		fake, setter, result = self.configure({
			"custom_short_name": field("custom_short_name", is_custom_field=1),
		})
		fake.db.set_value.assert_called_once_with(
			"Custom Field", {"dt": "Item", "fieldname": "custom_short_name"}, "allow_in_quick_entry", 1
		)
		setter.assert_not_called()
		self.assertEqual(result, ["custom_short_name"])
		fake.clear_cache.assert_called_once_with(doctype="Item")

	def test_standard_flags_use_property_setters_without_changing_stock_defaults(self):
		stock = field("is_stock_item", default="1")
		stock.allow_in_quick_entry = 1
		fake, setter, result = self.configure({
			"valuation_rate": field("valuation_rate"), "is_stock_item": stock,
		})
		self.assertEqual(result, ["valuation_rate", "is_stock_item"])
		self.assertEqual(setter.call_count, 2)
		setter.assert_any_call("Item", "valuation_rate", "allow_in_quick_entry", 1, "Check")
		setter.assert_any_call("Item", "is_stock_item", "allow_in_quick_entry", 0, "Check")
		fake.db.set_value.assert_not_called()
		self.assertEqual(stock.default, "1")

	def test_explicit_administrator_setters_and_required_fields_are_preserved(self):
		required = field("item_code")
		required.reqd = 1
		fake, setter, result = self.configure({
			"item_code": required, "custom_sku": field("custom_sku", is_custom_field=1),
		}, explicit={"custom_sku"})
		self.assertEqual(result, [])
		setter.assert_not_called()
		fake.db.set_value.assert_not_called()

	def test_missing_fields_are_not_created_and_matching_flags_are_unchanged(self):
		name = field("item_name")
		name.allow_in_quick_entry = 1
		fake, setter, result = self.configure({"item_name": name})
		self.assertEqual(result, [])
		fake.db.set_value.assert_not_called()
		setter.assert_not_called()
		fake.clear_cache.assert_not_called()

	def test_system_generated_custom_fields_follow_native_property_setter_behavior(self):
		fake, setter, result = self.configure({
			"custom_specifications": field("custom_specifications", is_custom_field=1, is_system_generated=1),
		})
		setter.assert_called_once_with("Item", "custom_specifications", "allow_in_quick_entry", 1, "Check")
		fake.db.set_value.assert_not_called()
		self.assertEqual(result, ["custom_specifications"])

	def test_install_initializes_even_with_installer_premarked_patch_log(self):
		with patch.object(item_quick_entry, "frappe") as fake, patch.object(
			item_quick_entry, "configure_defaults"
		) as configure, patch("frappe.modules.patch_handler.executed", return_value=True), patch(
			"frappe.modules.patch_handler.update_patch_log"
		) as log:
			fake.db.exists.return_value = True
			item_quick_entry.after_install()
			configure.assert_called_once_with()
			log.assert_not_called()

	def test_install_without_premarked_patches_records_completed_initialization(self):
		with patch.object(item_quick_entry, "frappe") as fake, patch.object(
			item_quick_entry, "configure_defaults"
		) as configure, patch("frappe.modules.patch_handler.executed", return_value=False), patch(
			"frappe.modules.patch_handler.update_patch_log"
		) as log:
			fake.db.exists.return_value = True
			item_quick_entry.after_install()
			configure.assert_called_once_with()
			log.assert_called_once_with(item_quick_entry.PATCH)

	def test_install_without_item_does_not_initialize_or_record_completion(self):
		with patch.object(item_quick_entry, "frappe") as fake, patch.object(
			item_quick_entry, "configure_defaults"
		) as configure, patch("frappe.modules.patch_handler.update_patch_log") as log:
			fake.db.exists.return_value = False
			item_quick_entry.after_install()
			configure.assert_not_called()
			log.assert_not_called()

	def test_migration_does_not_repeat_completed_initialization(self):
		from frappe.modules.patch_handler import run_single

		with patch.object(frappe, "conf", frappe._dict()), patch(
			"frappe.modules.patch_handler.executed", return_value=True
		), patch("frappe.modules.patch_handler.execute_patch") as execute:
			self.assertTrue(run_single(item_quick_entry.PATCH))
			execute.assert_not_called()
