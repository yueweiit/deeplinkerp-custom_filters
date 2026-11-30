import csv
import hashlib
import json
import re
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import frappe

from custom_filters import item_entry


class TestItemEntry(unittest.TestCase):
	def setUp(self):
		self.fake = Mock()
		self.fake.session.user = "entry@example.test"
		self.fake.local.message_log = []
		for name in ("ValidationError", "PermissionError", "DuplicateEntryError"):
			setattr(self.fake, name, getattr(frappe, name))
		self.fake.parse_json = json.loads
		def throw(message, error=frappe.ValidationError):
			raise error(message)
		self.fake.throw.side_effect = throw
		self.fields = [frappe._dict(fieldname=name, fieldtype="Data", permlevel=0, reqd=0, allow_in_quick_entry=1,
			hidden=0, read_only=0, is_virtual=0) for name in ("item_code", "item_name", "custom_new")]
		self.fake.get_meta.return_value.fields = self.fields
		self.fake.db.exists.return_value = False
		self.operation = Mock(owner=self.fake.session.user, item_name="IT-1")
		self.doc = Mock()
		self.doc.name = "IT-1"
		self.doc.as_dict.return_value = {"doctype": "Item", "name": "IT-1"}
		self.fake.new_doc.return_value = self.doc
		def get_doc(doctype, name=None):
			if isinstance(doctype, dict):
				self.operation.request_hash = doctype["request_hash"]
				return self.operation
			return self.operation if doctype == item_entry.REQUEST_DOCTYPE else self.doc
		self.fake.get_doc.side_effect = get_doc
		self.key = "request_key_12345678901234567890"
		self.values = {"item_code": "IT-1", "item_name": "Test"}
		self.addCleanup(patch.stopall)
		patch.object(item_entry, "frappe", self.fake).start()
		patch.object(item_entry, "_", lambda text: text).start()
		patch.object(item_entry, "get_permitted_fields", return_value=[field.fieldname for field in self.fields]).start()

	def test_receipt_and_item_use_one_transaction_and_native_item_permissions(self):
		result = item_entry.create_item(self.values, self.key)
		self.assertEqual(result["status"], "saved")
		self.operation.insert.assert_called_once_with(ignore_permissions=True)
		self.doc.insert.assert_called_once_with()
		self.doc.update.assert_called_once_with(self.values)
		self.operation.db_set.assert_called_once_with("item_name", "IT-1", update_modified=False)
		self.fake.db.commit.assert_not_called()

	def test_permission_failure_precedes_any_receipt_or_insert(self):
		self.fake.has_permission.side_effect = frappe.PermissionError("Not permitted")
		self.assertEqual(item_entry.create_item(self.values, self.key)["status"], "blocked")
		self.fake.get_doc.assert_not_called()
		self.fake.new_doc.assert_not_called()
		self.fake.db.rollback.assert_called_once()

	def test_success_replay_checks_hash_owner_and_current_read_permission(self):
		self.fake.db.exists.return_value = True
		self.operation.request_hash = item_entry._payload(self.values)[1]
		result = item_entry.create_item(self.values, self.key)
		self.assertTrue(result["replayed"])
		self.fake.new_doc.assert_not_called()
		self.doc.check_permission.assert_called_once_with("read")
		self.doc.apply_fieldlevel_read_permissions.assert_called_once_with()

	def test_denied_read_on_replay_keeps_the_request_blocked_instead_of_retrying_a_fresh_insert(self):
		self.fake.db.exists.return_value = True
		self.operation.request_hash = item_entry._payload(self.values)[1]
		self.doc.check_permission.side_effect = frappe.PermissionError("Read permission revoked")
		self.assertEqual(item_entry.create_item(self.values, self.key)["status"], "blocked")
		self.fake.new_doc.assert_not_called()

	def test_changed_payload_and_deleted_item_block_recreation(self):
		self.fake.db.exists.return_value = True
		self.operation.request_hash = "other payload"
		self.assertEqual(item_entry.create_item(self.values, self.key)["status"], "blocked")
		self.operation.request_hash = item_entry._payload(self.values)[1]
		self.fake.db.exists.side_effect = lambda doctype, name: doctype != "Item"
		self.assertEqual(item_entry.create_item(self.values, self.key)["status"], "blocked")
		self.fake.new_doc.assert_not_called()

	def test_concurrent_same_key_rolls_back_snapshot_and_replays(self):
		self.fake.db.exists.side_effect = lambda doctype, name: doctype == "Item"
		self.operation.insert.side_effect = frappe.DuplicateEntryError("same key")
		result = item_entry.create_item(self.values, self.key)
		self.assertTrue(result["replayed"])
		self.fake.db.rollback.assert_called_once()
		self.fake.new_doc.assert_not_called()

	def test_validation_failure_rolls_back_receipt_and_removes_row_popups(self):
		def fail():
			self.fake.local.message_log.append("row validation failed")
			raise frappe.ValidationError("Invalid item group")
		self.doc.insert.side_effect = fail
		result = item_entry.create_item(self.values, self.key)
		self.assertEqual(result["status"], "failed")
		self.assertEqual(result["message"], "Invalid item group")
		self.fake.db.rollback.assert_called_once()
		self.assertEqual(self.fake.local.message_log, [])
		self.operation.db_set.assert_not_called()

	def test_unexpected_failure_rolls_back_and_propagates(self):
		self.doc.insert.side_effect = RuntimeError("database connection lost")
		with self.assertRaises(RuntimeError):
			item_entry.create_item(self.values, self.key)
		self.fake.db.rollback.assert_called_once()

	def test_native_validation_messages_are_preserved_when_exception_has_no_text(self):
		def fail():
			self.fake.local.message_log.append({"message": "Item Group QA-MISSING does not exist"})
			raise frappe.ValidationError()
		self.doc.insert.side_effect = fail
		result = item_entry.create_item(self.values, self.key)
		self.assertEqual(result["message"], "Item Group QA-MISSING does not exist")
		self.assertEqual(self.fake.local.message_log, [])

	def test_field_selection_and_write_permissions_are_rechecked(self):
		for flags in ({"hidden": 1}, {"read_only": 1}, {"is_virtual": 1}, {"allow_in_quick_entry": 0}):
			with self.subTest(flags=flags):
				field = self.fields[-1]
				old = dict(field)
				field.update(flags)
				self.assertEqual(item_entry.create_item({"custom_new": "x"}, self.key)["status"], "failed")
				field.clear()
				field.update(old)
		with patch.object(item_entry, "get_permitted_fields", return_value=["item_code"]):
			self.fields[1].permlevel = 1
			self.assertEqual(item_entry.create_item(self.values, self.key)["status"], "failed")
		self.doc.insert.assert_not_called()

	def test_create_only_permission_allows_level_zero_values_without_existing_item_write(self):
		with patch.object(item_entry, "get_permitted_fields", return_value=[]):
			result = item_entry.create_item(self.values, self.key)
		self.assertEqual(result["status"], "saved")
		self.fake.has_permission.assert_called_once_with("Item", "create", throw=True)
		self.doc.insert.assert_called_once_with()

	def test_create_only_permission_does_not_grant_higher_field_write_access(self):
		self.fields[-1].permlevel = 1
		with patch.object(item_entry, "get_permitted_fields", return_value=[]):
			result = item_entry.create_item({"item_code": "IT-1", "custom_new": "restricted"}, self.key)
		self.assertEqual(result["status"], "failed")
		self.doc.insert.assert_not_called()

	def test_explicit_higher_field_write_access_is_still_supported(self):
		self.fields[-1].permlevel = 1
		result = item_entry.create_item({"item_code": "IT-1", "custom_new": "allowed"}, self.key)
		self.assertEqual(result["status"], "saved")

	def test_system_attributes_nested_values_and_non_finite_numbers_are_rejected(self):
		for values in ({"doctype": "User"}, {"name": "existing"}, {"flags": {}}, {"item_name": []},
			{"item_name": float("nan")}, {"item_name": "x" * 100_001}):
			with self.subTest(values_type=list(values)):
				self.assertEqual(item_entry.create_item(values, self.key)["status"], "failed")
		self.doc.insert.assert_not_called()

	def test_stable_hash_is_order_independent_and_request_is_scoped_to_user(self):
		self.assertEqual(item_entry._payload(self.values)[1], item_entry._payload(dict(reversed(list(self.values.items()))))[1])
		item_entry.create_item(self.values, self.key)
		created = self.fake.get_doc.call_args_list[0].args[0]
		expected = hashlib.sha256(f"{self.fake.session.user}:{self.key}".encode()).hexdigest()
		self.assertEqual(created["name"], expected)
		self.assertEqual(item_entry.create_item(self.values, "short")["status"], "failed")

	def test_frontend_backend_and_request_metadata_have_three_language_resources(self):
		root = Path(__file__).resolve().parents[1]
		tools = (root / "public/js/item_entry_tools.js").read_text()
		front = set(re.findall(r'\bt\(\s*"([^"\n]+)"', tools))
		front.update(["Add Row", "Duplicate Selected Rows", "Delete Selected Rows", "Apply Defaults to Empty Cells",
			"Pending", "Saving", "Saved", "Failed", "Unconfirmed", "Blocked", "Save and Continue"])
		back = set(re.findall(r'_\("([^"\n]+)"', Path(item_entry.__file__).read_text()))
		back.update(["Item Entry Request", "Request Hash", "Created Item"])
		for language in ("en", "zh", "es"):
			with (root / "translations" / f"{language}.csv").open(newline="") as handle:
				catalog = {(row[0], row[2] if len(row) > 2 else ""): row[1] for row in csv.reader(handle) if len(row) > 1}
			for context, keys in (("Item Quick Entry", front), ("", back)):
				for key in keys:
					with self.subTest(language=language, key=key):
						self.assertTrue(catalog.get((key, context)), key)
						self.assertEqual(sorted(re.findall(r'\{\d+\}', key)), sorted(re.findall(r'\{\d+\}', catalog[(key, context)])))
