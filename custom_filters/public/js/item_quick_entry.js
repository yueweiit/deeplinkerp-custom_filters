(function () {
	if (frappe.ui.form.ItemQuickEntryForm?.__custom_filters_item_entry) return;
	const Base = frappe.ui.form.ItemQuickEntryForm || frappe.ui.form.QuickEntryForm;
	const basic_fields = new Set(["item_code", "item_name", "item_group", "stock_uom"]);
	const valuation_fields = new Set(["valuation_method", "valuation_rate"]);

	frappe.ui.form.ItemQuickEntryForm = class ItemQuickEntryForm extends Base {
		set_meta_and_mandatory_fields() {
			super.set_meta_and_mandatory_fields();
			// Keep metadata as the source of selection, labels, defaults and order.
			// Clone definitions before native controls apply dependency state.
			const fields = this.docfields
				.filter((field) => !["Section Break", "Column Break"].includes(field.fieldtype))
				.filter(
					(field) =>
						!field.hidden &&
						(!field.permlevel ||
							frappe.perm.has_perm(this.doctype, field.permlevel, "write", this.doc))
				)
				.map((field) => ({ ...field }));
			const groups = [
				[
					"basic",
					__("Basic Information", null, "Item Quick Entry"),
					fields.filter((field) => basic_fields.has(field.fieldname)),
				],
				[
					"valuation",
					__("Stock Valuation", null, "Item Quick Entry"),
					fields.filter((field) => valuation_fields.has(field.fieldname)),
				],
				[
					"additional",
					__("Additional Information", null, "Item Quick Entry"),
					fields.filter(
						(field) =>
							!basic_fields.has(field.fieldname) &&
							!valuation_fields.has(field.fieldname)
					),
				],
			];
			this.docfields = groups.flatMap(([name, label, selected]) => {
				if (!selected.length) return [];
				const split = Math.ceil(selected.length / 2);
				return [
					{ fieldtype: "Section Break", fieldname: `__cf_item_${name}`, label },
					...selected.slice(0, split),
					...(selected.length > 1
						? [
								{
									fieldtype: "Column Break",
									fieldname: `__cf_item_${name}_column`,
								},
								...selected.slice(split),
						  ]
						: []),
				];
			});
		}

		render_dialog() {
			this.size = "extra-large";
			super.render_dialog();
			this.$wrapper.addClass("cf-item-quick-entry");
			// Link callbacks and skip-insert prompts still create one Item only.
			if (
				this.doc.__islocal &&
				!this.skip_insert &&
				!this.after_insert &&
				!frappe._from_link &&
				!this.docfields.some((field) =>
					["Table", "Table MultiSelect"].includes(field.fieldtype)
				)
			) {
				this.add_custom_action(
					__("Save and Continue", null, "Item Quick Entry"),
					() => frappe.custom_filters.item_entry.save_and_continue(this),
					"cf-item-save-next"
				);
				this.add_custom_action(
					__("Bulk Add Items", null, "Item Quick Entry"),
					() => {
						if (!this.working)
							this.cf_bulk_entry =
								new frappe.custom_filters.item_entry.BulkItemEntry(this);
					},
					"cf-item-bulk-new"
				);
			}
			// Match the native Customize entry's permissions; server-side checks
			// remain in Customize Form and the normal Item save endpoint.
			if (
				frappe.model.can_create("Custom Field") &&
				frappe.model.can_create("Property Setter") &&
				frappe.model.can_read("Customize Form") &&
				frappe.model.can_write("Customize Form")
			) {
				this.add_custom_action(
					__("Field Settings", null, "Item Quick Entry"),
					() => {
						const url = frappe.utils.get_form_link(
							"Customize Form",
							"Customize Form",
							false,
							null,
							{ doc_type: this.doctype }
						);
						window.open(url, "_blank", "noopener");
					},
					"cf-item-field-settings"
				);
			}
		}
	};
	frappe.ui.form.ItemQuickEntryForm.__custom_filters_item_entry = true;
})();
