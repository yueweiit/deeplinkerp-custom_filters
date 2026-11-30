const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const source = fs.readFileSync(
	path.resolve(__dirname, "../public/js/item_entry_tools.js"),
	"utf8"
);

function fixture(
	handler = async () => ({
		status: "saved",
		doc: { doctype: "Item", name: "IT-1" },
	})
) {
	let count = 0;
	const calls = [],
		messages = [],
		cleared = [];
	const context = vm.createContext({
		__: (text, args) =>
			(args || []).reduce(
				(s, value, index) => s.replace(`{${index}}`, value),
				text
			),
		window: {},
		crypto: { randomUUID: () => `request_12345678901234567890_${++count}` },
		frappe: {
			custom_filters: {},
			provide() {},
			ui: {},
			model: {
				no_value_type: ["Section Break", "Column Break"],
				get_new_doc: () => ({
					doctype: "Item",
					name: `new-${++count}`,
					__islocal: 1,
					is_stock_item: 1,
					valuation_rate: 0,
					item_code: "default-code",
				}),
				clear_doc: (dt, name) => cleared.push(name),
			},
			utils: {
				escape_html: (text) => text,
				csv_to_array: (text) =>
					text.split("\n").map((line) => line.split("\t")),
			},
			call: async ({ args }) => {
				calls.push(JSON.parse(JSON.stringify(args)));
				return { message: await handler(args) };
			},
			msgprint: (message) => messages.push(message),
			show_alert: (message) => messages.push(message),
		},
	});
	vm.runInContext(source, context);
	const api = context.frappe.custom_filters.item_entry;
	return { api, calls, messages, cleared, context };
}

function batch(api, rows) {
	for (const row of rows) row.doc = { ...row.input };
	return Object.assign(Object.create(api.BulkItemEntry.prototype), {
		rows,
		busy: false,
		values: (row) => row.input,
		update() {},
	});
}

test("confirmed success is never resubmitted and confirmed failure accepts edits", async () => {
	let fail = true;
	const { api, calls } = fixture(async ({ values }) =>
		values.item_code === "BAD" && fail
			? { status: "failed", message: "Invalid group" }
			: { status: "saved", doc: { name: values.item_code } }
	);
	const rows = ["GOOD", "BAD"].map((code) => ({
		status: "draft",
		touched: true,
		input: { item_code: code },
	}));
	const view = batch(api, rows);
	await view.save();
	assert.deepEqual(
		rows.map((row) => row.status),
		["saved", "failed"]
	);
	assert.equal(rows[1].request, null);
	rows[1].input.item_code = "FIXED";
	fail = false;
	await view.save();
	assert.deepEqual(
		calls.map((call) => call.values.item_code),
		["GOOD", "BAD", "FIXED"]
	);
	assert.notEqual(calls[1].request_id, calls[2].request_id);
});

test("lost responses retry the exact same key and immutable payload", async () => {
	let first = true;
	const { api, calls } = fixture(async () => {
		if (first) {
			first = false;
			throw new Error("connection lost after commit");
		}
		return { status: "saved", doc: { name: "SERIES-1" }, replayed: true };
	});
	const row = { status: "draft" };
	await api.save_row(row, { item_code: "original" });
	assert.equal(row.status, "unknown");
	await api.save_row(row, { item_code: "changed" });
	assert.equal(row.status, "saved");
	assert.deepEqual(calls[0], calls[1]);
	await api.save_row(row, { item_code: "third" });
	assert.equal(calls.length, 2);
});

test("invalid success responses stay unconfirmed rather than clearing the request", async () => {
	const { api } = fixture(async () => ({ status: "saved" }));
	const row = { status: "draft" };
	await api.save_row(row, { item_code: "A" });
	assert.equal(row.status, "unknown");
	assert.ok(row.request);
});

test("duplicate item codes are stopped before any requests and untouched rows are skipped", async () => {
	const { api, calls } = fixture();
	const rows = [" DUP ", "DUP"].map((code) => ({
		status: "draft",
		touched: true,
		input: { item_code: code },
	}));
	rows.push({ status: "draft", touched: false, input: {} });
	await batch(api, rows).save();
	assert.equal(calls.length, 0);
	assert.deepEqual(
		rows.map((row) => row.status),
		["failed", "failed", "draft"]
	);
});

test("batch save is sequential and repeated clicks cannot submit rows twice", async () => {
	let finish;
	const { api, calls } = fixture(
		async () =>
			new Promise((resolve) => {
				finish = resolve;
			})
	);
	const view = batch(api, [
		{ status: "draft", touched: true, input: { item_code: "A" } },
	]);
	const pending = view.save();
	await view.save();
	assert.equal(calls.length, 1);
	finish({ status: "saved", doc: { name: "A" } });
	await pending;
	assert.equal(view.busy, false);
});

test("blocked rows retry the same request and protected rows cannot be deleted", async () => {
	const { api, calls } = fixture();
	const protectedRows = ["saved", "unknown", "blocked"].map((status) => ({
		status,
		touched: true,
		selected: true,
		input: { item_code: status },
	}));
	const removed = {
		status: "failed",
		selected: true,
		element: {
			remove() {
				this.removed = true;
			},
		},
	};
	const view = batch(api, [...protectedRows, removed]);
	view.delete_selected();
	assert.deepEqual(view.rows, protectedRows);
	assert.equal(removed.element.removed, true);
	protectedRows[2].request = {
		id: "original_request_1234567890",
		values: { item_code: "original" },
	};
	await api.save_row(protectedRows[2], { item_code: "changed" });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].request_id, "original_request_1234567890");
	assert.equal(calls[0].values.item_code, "original");
});

test("duplicating clears the item code and unique fields and ignores unknown requests", async () => {
	const { api } = fixture();
	const added = [];
	const view = batch(api, [
		{
			status: "saved",
			selected: true,
			input: { item_code: "A", custom_unique: "X", custom_sku: "SKU" },
		},
		{ status: "unknown", selected: true, input: { item_code: "B" } },
	]);
	view.fields = [
		{ fieldname: "item_code" },
		{ fieldname: "custom_unique", unique: 1 },
		{ fieldname: "custom_sku" },
	];
	view.add_row = (values, touched) => added.push({ values, touched });
	await view.duplicate_selected();
	assert.equal(added.length, 1);
	assert.deepEqual(added[0].values, {
		item_code: null,
		custom_unique: null,
		custom_sku: "SKU",
	});
});

function continuation() {
	const elements = {
		prop() {
			return this;
		},
		find() {
			return this;
		},
	};
	const entry = {
		doc: { doctype: "Item", name: "old-local", __islocal: 1 },
		docfields: [
			"item_code",
			"item_name",
			"item_group",
			"stock_uom",
			"valuation_method",
			"custom_sku",
			"valuation_rate",
		].map((fieldname) => ({ fieldname, fieldtype: "Data" })),
		fields_dict: {},
		footer: elements,
		$body: elements,
		$wrapper: elements,
		get_values: () => ({
			item_code: "CODE",
			item_name: "Name",
			item_group: "Group",
			stock_uom: "Unit",
			valuation_method: "FIFO",
			custom_sku: "SKU",
			valuation_rate: 8,
		}),
		async set_values(values) {
			this.resetValues = values;
		},
		refresh_dependency() {},
		focus_on_first_input() {},
	};
	return entry;
}

test("save and continue keeps only common choices and resets identifiers and cost", async () => {
	const { api, cleared } = fixture();
	const entry = continuation();
	await api.save_and_continue(entry);
	assert.equal(entry.resetValues.item_group, "Group");
	assert.equal(entry.resetValues.stock_uom, "Unit");
	assert.equal(entry.resetValues.valuation_method, "FIFO");
	for (const name of ["item_code", "item_name", "custom_sku"])
		assert.equal(entry.resetValues[name], null);
	assert.equal(entry.resetValues.valuation_rate, 0);
	assert.deepEqual(cleared, ["old-local"]);
	assert.equal(entry.working, false);
	assert.equal(entry.cf_continue_row, null);
});

test("failed continuation preserves inputs and a lost response blocks normal Save until confirmed", async () => {
	let attempt = 0;
	const { api, calls } = fixture(async () => {
		if (++attempt === 1) throw new Error("network lost");
		return { status: "saved", doc: { name: "CODE" }, replayed: true };
	});
	const entry = continuation();
	await api.save_and_continue(entry);
	assert.equal(entry.doc.name, "old-local");
	assert.equal(entry.working, true);
	entry.get_values = () => ({ item_code: "must-not-send" });
	await api.save_and_continue(entry);
	assert.deepEqual(calls[0], calls[1]);
	assert.equal(entry.working, false);
});

test("required validation and confirmed errors do not reset continuation inputs", async () => {
	const { api, calls } = fixture(async () => ({
		status: "failed",
		message: "Bad group",
	}));
	const entry = continuation();
	await api.save_and_continue(entry);
	assert.equal(entry.doc.name, "old-local");
	assert.equal(entry.working, false);
	assert.equal(entry.cf_continue_row.request, null);
	entry.get_values = () => null;
	await api.save_and_continue(entry);
	assert.equal(calls.length, 1);
});

function paste_view(api, context, rows, column = 0) {
	const view = batch(api, rows);
	view.fields = ["item_code", "item_name", "custom_sku"].map((fieldname) => ({
		fieldname,
	}));
	const setup = (row) => {
		row.doc ||= {};
		row.group = {
			fields_dict: Object.fromEntries(
				view.fields.map((field) => [
					field.fieldname,
					{
						df: field,
						async set_value(value) {
							row.doc[field.fieldname] = value;
						},
					},
				])
			),
		};
		return row;
	};
	view.rows.forEach(setup);
	view.add_row = () => {
		const row = setup({ status: "draft", touched: false });
		view.rows.push(row);
		return row;
	};
	context.$ = () => ({
		closest() {
			return this;
		},
		data(key) {
			return key === "row" ? view.rows[0] : column;
		},
	});
	return view;
}
const clipboard_event = (text) => ({
	originalEvent: { clipboardData: { getData: () => text } },
	target: {},
	preventDefault() {},
});

test("multi-cell paste starts at the chosen column, adds rows, and ignores a trailing empty line", async () => {
	const { api, context } = fixture();
	const view = paste_view(
		api,
		context,
		[{ status: "draft", touched: false }],
		1
	);
	await view.paste(clipboard_event("Name 1\tSKU1\nName 2\tSKU2\n"));
	assert.equal(view.rows.length, 2);
	assert.deepEqual(
		view.rows.map((row) => row.doc),
		[
			{ item_name: "Name 1", custom_sku: "SKU1" },
			{ item_name: "Name 2", custom_sku: "SKU2" },
		]
	);
	assert.ok(view.rows.every((row) => row.touched));
});

test("paste refuses locked ranges, extra columns and more than 100 rows without partial edits", async () => {
	const { api, context, messages } = fixture();
	const view = paste_view(api, context, [{ status: "saved", touched: true }]);
	await view.paste(clipboard_event("A\tB"));
	assert.deepEqual(view.rows[0].doc, {});
	view.rows[0].status = "draft";
	await view.paste(clipboard_event("A\tB\tC\tD"));
	await view.paste(clipboard_event(Array(101).fill("A").join("\n")));
	assert.deepEqual(view.rows[0].doc, {});
	assert.equal(view.rows.length, 1);
	assert.equal(messages.length, 3);
});

test("JSON controls serialize their value without allowing arbitrary nested request attributes", async () => {
	const { api, calls } = fixture();
	const entry = continuation();
	entry.docfields.push({ fieldname: "custom_json", fieldtype: "JSON" });
	entry.get_values = () => ({
		item_code: "A",
		custom_json: { color: "blue" },
	});
	await api.save_and_continue(entry);
	assert.equal(calls[0].values.custom_json, '{"color":"blue"}');
});

test("unconfirmed row messages render safely and leave the retry button enabled", () => {
	const { api, context } = fixture();
	const element = () => ({
		values: {},
		text(value) {
			this.textValue = value;
			return this;
		},
		empty() {
			return this;
		},
		appendTo() {
			return this;
		},
		attr() {
			return this;
		},
		prop(key, value) {
			this.values[key] = value;
			return this;
		},
		find() {
			return this;
		},
	});
	context.$ = element;
	context.strip_html = (value) => value.replace(/<[^>]*>/g, "");
	const row = {
		status: "unknown",
		message: "Unconfirmed <b>result</b>",
		number: element(),
		result: element(),
		element: element(),
		checkbox: element(),
		group: { fields_list: [] },
	};
	const view = Object.assign(Object.create(api.BulkItemEntry.prototype), {
		busy: false,
		rows: [row],
		root: element(),
		summary: element(),
		dialog: { footer: element(), get_close_btn: element },
	});
	view.update();
	assert.equal(view.dialog.footer.values.disabled, false);
});

test("slow paste blocks save, deletion, copy, close and a second paste until all values are applied", async () => {
	const { api, context, calls } = fixture();
	const view = paste_view(api, context, [
		{ status: "draft", touched: true, selected: true },
	]);
	const row = view.rows[0];
	row.doc = { item_code: "BEFORE", item_name: "before name" };
	view.values = (row) => ({ ...row.doc });
	let release;
	row.group.fields_dict.item_code.set_value = (value) =>
		new Promise((resolve) => {
			release = () => {
				row.doc.item_code = value;
				resolve();
			};
		});
	let closed = false;
	view.dialog = {
		hide() {
			closed = true;
		},
	};
	const paste = view.paste(clipboard_event("AFTER\tafter name"));
	assert.equal(view.filling, true);
	assert.equal(view.has_pending(), true);
	await view.save();
	view.delete_selected();
	await view.duplicate_selected();
	view.close();
	await view.paste(clipboard_event("OTHER\tother name"));
	assert.equal(calls.length, 0);
	assert.equal(view.rows.length, 1);
	assert.equal(closed, false);
	release();
	await paste;
	assert.equal(view.filling, false);
	await view.save();
	assert.equal(calls.length, 1);
	assert.equal(calls[0].values.item_code, "AFTER");
	assert.equal(calls[0].values.item_name, "after name");
	assert.equal(row.status, "saved");
});

test("default filling blocks save and always releases its lock after validation failure", async () => {
	const { api, calls } = fixture();
	const row = {
		status: "draft",
		touched: true,
		input: { item_code: "A", item_group: "" },
	};
	const view = batch(api, [row]);
	view.defaults = () => ({ item_group: "New group" });
	let finish;
	row.group = {
		set_value: () =>
			new Promise((resolve, reject) => {
				finish = reject;
			}),
	};
	const fill = view.apply_defaults();
	assert.equal(view.filling, true);
	await view.save();
	assert.equal(calls.length, 0);
	finish(new Error("Link validation failed"));
	await assert.rejects(fill, /Link validation failed/);
	assert.equal(view.filling, false);
	assert.equal(row.initializing, false);
	await view.save();
	assert.equal(calls.length, 1);
});

test("save and continue explicitly submits cleared optional defaults and preserves zero values", async () => {
	const { api, calls } = fixture(async () => ({
		status: "failed",
		message: "observe request",
	}));
	const entry = continuation();
	// Native get_values deliberately omits empty optional values.
	entry.get_values = () => ({ item_code: "A", valuation_rate: 0 });
	entry.fields_dict.custom_sku = { get_value: () => "" };
	entry.fields_dict.item_name = { get_value: () => undefined };
	await api.save_and_continue(entry);
	assert.ok(Object.hasOwn(calls[0].values, "custom_sku"));
	assert.equal(calls[0].values.custom_sku, "");
	assert.equal(calls[0].values.item_name, "");
	assert.equal(calls[0].values.valuation_rate, 0);
});
