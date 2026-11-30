(function () {
	frappe.provide("frappe.custom_filters");
	const t = (text, args) => __(text, args, "Item Quick Entry");
	const common_names = ["item_group", "stock_uom", "valuation_method"];
	const max_rows = 100;
	const clone = (value) => JSON.parse(JSON.stringify(value));
	const scalar = (field, value) =>
		field.fieldtype === "JSON" && value !== null && typeof value === "object"
			? JSON.stringify(value)
			: value;
	const locked = (row) => ["saved", "saving", "unknown", "blocked"].includes(row.status);
	const fields_for = (entry) =>
		entry.docfields.filter((field) => !frappe.model.no_value_type.includes(field.fieldtype));
	const new_values = () => {
		const doc = frappe.model.get_new_doc("Item", null, null, true);
		frappe.model.clear_doc("Item", doc.name);
		return doc;
	};
	const request_id = () => globalThis.crypto?.randomUUID?.() || frappe.utils.get_random(32);

	async function save_row(row, values) {
		if (row.status === "saved" || row.status === "saving") return;
		row.request ||= { id: request_id(), values: clone(values) };
		row.status = "saving";
		try {
			const response = await frappe.call({
				method: "custom_filters.item_entry.create_item",
				args: { values: row.request.values, request_id: row.request.id },
				silent: true,
			});
			const result = response.message;
			if (!["saved", "failed", "blocked"].includes(result?.status))
				throw new Error("Invalid response");
			if (result.status === "saved" && !result.doc?.name) throw new Error("Missing Item");
			row.status = result.status;
			row.message = result.message || "";
			row.saved_doc = result.doc;
			if (result.status === "failed") row.request = null;
		} catch (error) {
			// Keep the immutable payload and key until the server confirms whether
			// this request committed. An unknown response is never a fresh insert.
			row.status = "unknown";
			row.message = t(
				"Save result is unconfirmed. Retry to confirm without creating a duplicate."
			);
		}
		return row;
	}

	async function save_and_continue(entry) {
		if (entry.cf_continue_busy || (entry.working && !entry.cf_continue_row?.request)) return;
		const state = entry.cf_continue_row || { status: "draft" };
		let values = state.request?.values || entry.get_values(false, true);
		if (!values) return;
		if (!state.request)
			values = Object.fromEntries(
				fields_for(entry).map((field) => {
					const control = entry.fields_dict[field.fieldname];
					const value = control?.get_value
						? control.get_value()
						: values[field.fieldname];
					// Native get_values omits empty optional fields. Sending an explicit
					// empty value prevents new_doc from restoring a cleared default.
					return [field.fieldname, scalar(field, value ?? "")];
				})
			);
		entry.cf_continue_row = state;
		entry.cf_continue_busy = true;
		entry.working = true;
		const buttons = entry.footer.find("button");
		buttons.prop("disabled", true);
		entry.$body.find("input,select,textarea,button").prop("disabled", true);
		try {
			await save_row(state, values);
			if (state.status !== "saved") {
				frappe.msgprint({
					message: frappe.utils.escape_html(state.message),
					indicator: "orange",
				});
				return;
			}
			const old_name = entry.doc.name;
			const next = frappe.model.get_new_doc("Item", null, null, true);
			for (const field of fields_for(entry)) {
				if (
					field.unique ||
					[
						"item_code",
						"item_name",
						"custom_dpci",
						"custom_external_code",
						"custom_sku",
					].includes(field.fieldname)
				)
					delete next[field.fieldname];
			}
			for (const name of common_names) {
				if (Object.hasOwn(values, name)) next[name] = values[name];
			}
			entry.doc = next;
			frappe.model.clear_doc("Item", old_name);
			for (const field of Object.values(entry.fields_dict)) {
				field.doc = next;
				field.doctype = "Item";
				field.docname = next.name;
			}
			await entry.set_values(
				Object.fromEntries(
					fields_for(entry).map((field) => [
						field.fieldname,
						next[field.fieldname] ?? null,
					])
				)
			);
			entry.cf_continue_row = null;
			entry.refresh_dependency();
			entry.focus_on_first_input();
			if (window.cur_list?.doctype === "Item") window.cur_list.refresh();
			frappe.show_alert({
				message: t("Item {0} saved. Continue entering the next item.", [
					state.saved_doc.name,
				]),
				indicator: "green",
			});
		} finally {
			const pending = ["unknown", "blocked"].includes(state.status);
			entry.cf_continue_busy = false;
			entry.working = pending;
			buttons.prop("disabled", pending);
			entry.$wrapper.find(".cf-item-save-next").prop("disabled", false);
			entry.$body.find("input,select,textarea,button").prop("disabled", pending);
		}
	}

	class BulkItemEntry {
		constructor(entry) {
			this.entry = entry;
			this.fields = fields_for(entry).map((field) => ({ ...field }));
			this.rows = [];
			this.busy = false;
			this.filling = false;
			const common = this.fields.filter((field) => common_names.includes(field.fieldname));
			this.dialog = new frappe.ui.Dialog({
				title: t("Bulk Add Items"),
				size: "extra-large",
				static: true,
				fields: [
					{ fieldtype: "Section Break", label: t("Defaults for New Rows") },
					...common.flatMap((field, index) => [
						...(index ? [{ fieldtype: "Column Break" }] : []),
						{
							...field,
							fieldname: `common_${field.fieldname}`,
							reqd: 0,
							default: entry.get_value(field.fieldname),
							depends_on: null,
							mandatory_depends_on: null,
							read_only_depends_on: null,
						},
					]),
					{ fieldtype: "Section Break" },
					{ fieldtype: "HTML", fieldname: "item_rows" },
				],
				primary_action_label: t("Save Pending Rows"),
				primary_action: () => this.save(),
				secondary_action_label: t("Back"),
				secondary_action: () => this.close(),
			});
			this.dialog.$wrapper.addClass("cf-item-bulk");
			this.dialog
				.get_close_btn()
				.show()
				.removeAttr("data-dismiss")
				.off("click")
				.on("click", (event) => {
					event.stopImmediatePropagation();
					this.close();
				});
			this.root = this.dialog.fields_dict.item_rows.$wrapper;
			this.render();
			for (let i = 0; i < 3; i++) this.add_row();
			this.before_unload = (event) => {
				if (this.has_pending()) {
					event.preventDefault();
					event.returnValue = "";
				}
			};
			window.addEventListener("beforeunload", this.before_unload);
			this.dialog.onhide = () =>
				window.removeEventListener("beforeunload", this.before_unload);
			this.dialog.show();
		}

		render() {
			this.root.empty();
			const toolbar = $('<div class="cf-item-bulk-toolbar"></div>').appendTo(this.root);
			for (const [label, action] of [
				["Add Row", () => this.add_row()],
				["Duplicate Selected Rows", () => this.duplicate_selected()],
				["Delete Selected Rows", () => this.delete_selected()],
				["Apply Defaults to Empty Cells", () => this.apply_defaults()],
			])
				$('<button type="button" class="btn btn-default btn-sm"></button>')
					.text(t(label))
					.on("click", action)
					.appendTo(toolbar);
			this.summary = $(
				'<span class="text-muted" role="status" aria-live="polite"></span>'
			).appendTo(toolbar);
			$('<p class="text-muted"></p>')
				.text(
					t(
						"One item per row. Paste Excel cells without headers. Saved rows are locked. Up to {0} rows.",
						[max_rows]
					)
				)
				.appendTo(this.root);
			const table = $(
				'<table class="table table-bordered cf-item-bulk-table"></table>'
			).appendTo($('<div class="cf-item-bulk-scroll"></div>').appendTo(this.root));
			const header = $("<tr></tr>").appendTo($("<thead></thead>").appendTo(table));
			$("<th></th>").text(t("Row")).appendTo(header);
			for (const field of this.fields)
				$("<th></th>")
					.text(__(field.label, null, "Item") + (field.reqd ? " *" : ""))
					.appendTo(header);
			$("<th></th>").text(t("Save Result")).appendTo(header);
			this.body = $("<tbody></tbody>").appendTo(table);
			this.root.find(".cf-item-bulk-scroll").on("scroll", () => {
				for (const row of this.rows)
					for (const control of row.group.fields_list) control.awesomplete?.close();
			});
			// Capture multi-cell paste before native Data controls interpret the
			// entire clipboard as one value and apply that cell's length limit.
			this.root[0].addEventListener(
				"paste",
				(event) => {
					const text = event.clipboardData?.getData("text/plain");
					if (
						!event.target.matches("input,textarea") ||
						!event.target.closest(".cf-item-bulk-cell") ||
						!text ||
						(!text.includes("\t") && !text.includes("\n"))
					)
						return;
					event.preventDefault();
					event.stopImmediatePropagation();
					this.paste({
						originalEvent: event,
						target: event.target,
						preventDefault() {},
					}).catch((error) =>
						frappe.msgprint({
							message: frappe.utils.escape_html(String(error.message || error)),
							indicator: "red",
						})
					);
				},
				true
			);
		}

		defaults() {
			return Object.fromEntries(
				common_names
					.map((name) => [name, this.dialog.get_value(`common_${name}`)])
					.filter(([, value]) => value !== undefined && value !== null && value !== "")
			);
		}

		add_row(values = {}, touched = false) {
			if (this.busy || this.filling) return;
			if (this.rows.length >= max_rows) {
				frappe.msgprint(t("A batch can contain at most {0} rows.", [max_rows]));
				return;
			}
			const row = {
				doc: Object.assign(new_values(), this.defaults(), values),
				status: "draft",
				touched,
				selected: false,
				initializing: true,
			};
			row.group = new frappe.ui.FieldGroup({ fields: [], is_dialog: true, doc: row.doc });
			row.element = $("<tr></tr>").appendTo(this.body);
			const select = $("<td></td>").appendTo(row.element);
			row.checkbox = $('<input type="checkbox">')
				.attr("aria-label", t("Select Row"))
				.appendTo(select)
				.on("change", () => {
					row.selected = row.checkbox.prop("checked");
				});
			row.number = $("<span></span>").appendTo(select);
			for (const [index, field] of this.fields.entries()) {
				const cell = $('<td class="cf-item-bulk-cell"></td>')
					.data({ row, column: index })
					.appendTo(row.element);
				const control = frappe.ui.form.make_control({
					parent: cell,
					doc: row.doc,
					render_input: true,
					only_input: true,
					df: {
						...field,
						onchange: () => {
							if (!row.initializing && !locked(row) && !this.busy) {
								row.touched = true;
								row.status = "draft";
								row.message = "";
								row.group.refresh_dependency();
								this.update();
							}
						},
					},
				});
				const native_status = control.get_status.bind(control);
				control.$input?.on("awesomplete-open", () => {
					const dropdown = control.awesomplete?.ul;
					if (!dropdown) return;
					const rect = control.input.getBoundingClientRect();
					const below = window.innerHeight - rect.bottom - 12;
					const above = rect.top - 12;
					const upward = below < 160 && above > below;
					const height = Math.max(80, Math.min(240, upward ? above : below));
					Object.assign(dropdown.style, {
						position: "fixed",
						left: `${rect.left}px`,
						width: `${rect.width}px`,
						top: upward ? "auto" : `${rect.bottom}px`,
						bottom: upward ? `${window.innerHeight - rect.top}px` : "auto",
						maxHeight: `${height}px`,
						overflowY: "auto",
						zIndex: 1060,
					});
				});
				control.get_status = () =>
					locked(row) || this.busy || this.filling
						? control.df.hidden_due_to_dependency
							? "None"
							: "Read"
						: native_status();
				row.group.fields_dict[field.fieldname] = control;
				row.group.fields_list.push(control);
				control.set_input(row.doc[field.fieldname] ?? null);
			}
			row.result = $('<td class="cf-item-bulk-result" role="status"></td>').appendTo(
				row.element
			);
			row.initializing = false;
			row.group.refresh_dependency();
			this.rows.push(row);
			this.update();
			return row;
		}

		values(row) {
			return Object.fromEntries(
				this.fields.map((field) => {
					const control = row.group.fields_dict[field.fieldname];
					return [
						field.fieldname,
						scalar(field, control.get_value() ?? row.doc[field.fieldname] ?? null),
					];
				})
			);
		}

		async duplicate_selected() {
			if (this.busy || this.filling) return;
			const selected = this.rows.filter(
				(row) => row.selected && ["draft", "failed", "saved"].includes(row.status)
			);
			if (this.rows.length + selected.length > max_rows)
				return frappe.msgprint(t("A batch can contain at most {0} rows.", [max_rows]));
			for (const row of selected) {
				const values = this.values(row);
				for (const field of this.fields)
					if (field.fieldname === "item_code" || field.unique)
						values[field.fieldname] = null;
				this.add_row(values, true);
			}
		}

		delete_selected() {
			if (this.busy || this.filling) return;
			this.rows = this.rows.filter((row) => {
				if (!row.selected || locked(row)) return true;
				row.element.remove();
				return false;
			});
			this.update();
		}

		async fill_rows(action) {
			if (this.busy || this.filling) return;
			this.filling = true;
			this.update();
			try {
				await action();
			} finally {
				this.filling = false;
				this.update();
			}
		}

		async apply_defaults() {
			if (this.busy || this.filling) return;
			const rows = this.rows.filter((row) => !locked(row));
			const defaults = Object.entries(this.defaults());
			const snapshots = new Map(rows.map((row) => [row, this.values(row)]));
			await this.fill_rows(async () => {
				for (const row of rows) {
					row.initializing = true;
					try {
						for (const [name, value] of defaults) {
							if (!snapshots.get(row)[name]) await row.group.set_value(name, value);
						}
					} finally {
						row.initializing = false;
					}
				}
			});
		}

		async paste(event) {
			const text = event.originalEvent?.clipboardData?.getData("text/plain");
			if (!text || (!text.includes("\t") && !text.includes("\n"))) return;
			event.preventDefault();
			if (this.busy || this.filling) return;
			const cell = $(event.target).closest(".cf-item-bulk-cell");
			const start = this.rows.indexOf(cell.data("row")),
				column = cell.data("column");
			const data = frappe.utils.csv_to_array(text, "\t");
			while (data.length && data.at(-1).every((value) => value === "")) data.pop();
			if (
				start + data.length > max_rows ||
				data.some((values) => column + values.length > this.fields.length)
			) {
				frappe.msgprint(
					t("Pasted data exceeds the available columns or the {0}-row limit.", [
						max_rows,
					])
				);
				return;
			}
			if (this.rows.slice(start, start + data.length).some(locked)) {
				frappe.msgprint(t("Pasted data overlaps saved or unconfirmed rows."));
				return;
			}
			while (this.rows.length < start + data.length) this.add_row();
			const rows = this.rows.slice(start, start + data.length);
			await this.fill_rows(async () => {
				for (const [offset, values] of data.entries()) {
					const row = rows[offset];
					for (const [index, value] of values.entries()) {
						const field = this.fields[column + index];
						const control = row.group.fields_dict[field.fieldname];
						if (control.df.read_only || control.df.hidden_due_to_dependency) continue;
						await control.set_value(control.parse ? control.parse(value) : value);
					}
					row.touched = true;
				}
			});
		}

		update() {
			const working = Boolean(this.busy || this.filling);
			const labels = {
				draft: "Pending",
				saving: "Saving",
				saved: "Saved",
				failed: "Failed",
				unknown: "Unconfirmed",
				blocked: "Blocked",
			};
			for (const [index, row] of this.rows.entries()) {
				row.number.text(index + 1);
				row.result.empty();
				$("<strong></strong>").text(t(labels[row.status])).appendTo(row.result);
				if (row.saved_doc) $("<div></div>").text(row.saved_doc.name).appendTo(row.result);
				if (row.message)
					$('<div class="text-muted"></div>')
						.text(strip_html(row.message))
						.appendTo(row.result);
				row.element.attr("data-save-status", row.status);
				row.checkbox.prop("disabled", working);
				const is_locked = locked(row) || working;
				if (row.last_lock !== is_locked) {
					row.last_lock = is_locked;
					for (const control of row.group.fields_list) control.refresh();
				}
			}
			this.root.find(".cf-item-bulk-toolbar button").prop("disabled", working);
			this.dialog.footer.find("button").prop("disabled", working);
			this.dialog.get_close_btn().prop("disabled", working);
			for (const name of common_names) {
				this.dialog.fields_dict?.[`common_${name}`]?.$input?.prop("disabled", working);
			}
			this.summary.text(
				t("{0} rows; {1} saved; {2} failed; {3} unconfirmed.", [
					this.rows.length,
					this.rows.filter((row) => row.status === "saved").length,
					this.rows.filter((row) => ["failed", "blocked"].includes(row.status)).length,
					this.rows.filter((row) => row.status === "unknown").length,
				])
			);
		}

		async save() {
			if (this.busy || this.filling) return;
			const pending = this.rows.filter((row) => row.touched && row.status !== "saved");
			const snapshots = new Map(
				pending.map((row) => [row, row.request?.values || this.values(row)])
			);
			const codes = new Map();
			for (const row of pending) {
				const code = String(snapshots.get(row).item_code || "").trim();
				if (code) codes.set(code, [...(codes.get(code) || []), row]);
			}
			const duplicates = new Set(
				[...codes.values()].filter((rows) => rows.length > 1).flat()
			);
			this.busy = true;
			this.update();
			try {
				for (const row of pending) {
					if (duplicates.has(row) && !row.request) {
						row.status = "failed";
						row.message = t("Item code is repeated within this batch.");
						continue;
					}
					const promise = save_row(row, snapshots.get(row));
					this.update();
					await promise;
					if (row.status === "saved") {
						Object.assign(row.doc, row.saved_doc);
						for (const control of row.group?.fields_list || []) {
							if (row.saved_doc[control.df.fieldname] !== undefined)
								control.set_input(row.saved_doc[control.df.fieldname]);
						}
					}
					this.update();
				}
			} finally {
				this.busy = false;
				this.update();
				if (window.cur_list?.doctype === "Item") window.cur_list.refresh();
			}
		}

		has_pending() {
			return (
				Boolean(this.filling) ||
				this.rows.some((row) => row.touched && row.status !== "saved")
			);
		}

		close() {
			if (this.busy || this.filling) return;
			if (this.has_pending())
				frappe.confirm(t("There are unsaved or unconfirmed rows. Close this batch?"), () =>
					this.dialog.hide()
				);
			else this.dialog.hide();
		}
	}

	frappe.custom_filters.item_entry = { save_row, save_and_continue, BulkItemEntry, fields_for };
})();
