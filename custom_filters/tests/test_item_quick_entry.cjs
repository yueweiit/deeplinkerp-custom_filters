// Run with node --test; selection and fallback use Frappe's actual QuickEntryForm.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const app = path.resolve(__dirname, "../..");
const native = fs.readFileSync(
	path.join(app, "../frappe/frappe/public/js/frappe/form/quick_entry.js"),
	"utf8"
);
const source = fs.readFileSync(
	path.join(app, "custom_filters/public/js/item_quick_entry.js"),
	"utf8"
);

function fixture(fields, admin = true, translate = (value) => value) {
	const meta = { quick_entry: 1, fields };
	const actions = [],
		opened = [];
	const context = vm.createContext({
		__: translate,
		$: { map: (values, fn) => values.flatMap((value) => fn(value) ?? []) },
		window: { open: (...args) => opened.push(args) },
		frappe: {
			provide() {},
			get_meta: () => meta,
			ui: {
				form: {},
				Dialog: class {
					constructor(options) {
						Object.assign(this, options);
					}
				},
			},
			perm: { has_perm: (doctype, level) => level === 0 },
			model: {
				can_create: () => admin,
				can_read: () => admin,
				can_write: () => admin,
			},
			utils: {
				get_form_link: (doctype, name, html, text, query) =>
					`/desk/customize-form/${encodeURIComponent(
						name
					)}?doc_type=${query.doc_type}`,
			},
		},
	});
	vm.runInContext(native, context);
	const Base = context.frappe.ui.form.QuickEntryForm;
	Base.prototype.render_dialog = function () {
		this.native_rendered = true;
		this.$wrapper = { addClass() {} };
	};
	Base.prototype.add_custom_action = (label, action) =>
		actions.push({ label, action });
	vm.runInContext(source, context);
	const Form = context.frappe.ui.form.ItemQuickEntryForm;
	const form = new Form("Item", null, null, {
		doctype: "Item",
		name: "new-item",
		__islocal: 1,
	});
	form.set_meta_and_mandatory_fields();
	return { form, Form, Base, fields, meta, actions, opened, context };
}

const field = (fieldname, more = {}) => ({
	fieldname,
	label: fieldname,
	fieldtype: "Data",
	...more,
});
const values = (form) =>
	form.docfields.filter(
		(f) => !["Section Break", "Column Break"].includes(f.fieldtype)
	);

test("native mandatory fields remain and optional visibility follows metadata", () => {
	const { form } = fixture([
		field("item_code", { reqd: 1 }),
		field("item_name", { allow_in_quick_entry: 1 }),
		field("custom_short_name", { allow_in_quick_entry: 1 }),
		field("custom_item_short_name"),
	]);
	assert.deepEqual(
		Array.from(values(form), (f) => f.fieldname),
		["item_code", "item_name", "custom_short_name"]
	);
	assert.equal(form.is_quick_entry(), true);
});

test("new custom fields, labels and metadata order need no field whitelist", () => {
	const { form } = fixture([
		field("custom_new_select", {
			label: "New selector",
			fieldtype: "Select",
			options: "One\nTwo",
			allow_in_quick_entry: 1,
		}),
		field("custom_sku", { label: "Renamed SKU", allow_in_quick_entry: 1 }),
	]);
	assert.deepEqual(
		Array.from(values(form), (f) => f.fieldname),
		["custom_new_select", "custom_sku"]
	);
	assert.equal(values(form)[0].options, "One\nTwo");
	assert.equal(values(form)[1].label, "Renamed SKU");
});

test("hidden, read-only, virtual and inaccessible higher-permission fields stay out", () => {
	const { form } = fixture([
		field("item_code", { reqd: 1 }),
		...[
			{ hidden: 1 },
			{ read_only: 1 },
			{ is_virtual: 1 },
			{ permlevel: 1 },
		].map((flags, i) =>
			field(`custom_${i}`, { allow_in_quick_entry: 1, ...flags })
		),
	]);
	assert.deepEqual(
		Array.from(values(form), (f) => f.fieldname),
		["item_code"]
	);
});

test("selected fields are grouped into two columns without changing shared metadata", () => {
	const fields = [
		"item_code",
		"item_name",
		"item_group",
		"stock_uom",
		"valuation_method",
		"valuation_rate",
		"custom_sku",
		"custom_short_name",
	].map((name) => field(name, { allow_in_quick_entry: 1, default: "value" }));
	const before = JSON.stringify(fields);
	const { form } = fixture(fields);
	assert.equal(
		form.docfields.filter((f) => f.fieldtype === "Section Break").length,
		3
	);
	assert.equal(
		form.docfields.filter((f) => f.fieldtype === "Column Break").length,
		3
	);
	values(form)[0].hidden = 1;
	assert.equal(JSON.stringify(fields), before);
	assert.equal(values(form)[0].default, "value");
});

test("native full-form fallbacks remain for tables and disabled quick entry", () => {
	const { form, meta } = fixture([
		field("custom_rows", { reqd: 1, fieldtype: "Table" }),
	]);
	assert.equal(form.is_quick_entry(), false);
	meta.quick_entry = 0;
	assert.equal(form.is_quick_entry(), false);
	const empty = fixture([]);
	assert.equal(empty.form.is_quick_entry(), false);
});

test("dialog is wide and authorized settings open separately without changing the draft", () => {
	const { form, actions, opened } = fixture([
		field("item_code", { reqd: 1 }),
	]);
	form.doc.item_code = "DRAFT";
	form.render_dialog();
	assert.equal(form.size, "extra-large");
	assert.equal(form.native_rendered, true);
	assert.deepEqual(
		actions.map((action) => action.label),
		["Save and Continue", "Bulk Add Items", "Field Settings"]
	);
	actions.find((action) => action.label === "Field Settings").action();
	assert.equal(
		opened[0][0],
		"/desk/customize-form/Customize%20Form?doc_type=Item"
	);
	assert.equal(opened[0][1], "_blank");
	assert.equal(opened[0][2], "noopener");
	assert.equal(form.doc.item_code, "DRAFT");
});

test("users without customization permissions have no settings action", () => {
	const { form, actions } = fixture([field("item_code", { reqd: 1 })], false);
	form.render_dialog();
	assert.equal(
		actions.some((action) => action.label === "Field Settings"),
		false
	);
});

test("native saves and callbacks are inherited and script registration is idempotent", () => {
	const { form, Base, Form, context } = fixture([
		field("item_code", { reqd: 1 }),
	]);
	assert.equal(form.insert, Base.prototype.insert);
	assert.equal(form.update_doc, Base.prototype.update_doc);
	assert.equal(
		form.process_after_insert,
		Base.prototype.process_after_insert
	);
	vm.runInContext(source, context);
	assert.equal(context.frappe.ui.form.ItemQuickEntryForm, Form);
});

for (const language of ["zh", "en", "es"]) {
	test(`group titles and settings action use scoped ${language} resources`, () => {
		const keys = [
			"Basic Information",
			"Stock Valuation",
			"Additional Information",
			"Field Settings",
		];
		const rows = fs
			.readFileSync(
				path.join(app, `custom_filters/translations/${language}.csv`),
				"utf8"
			)
			.split(/\r?\n/)
			.map((row) => row.split(","))
			.filter(
				(row) => keys.includes(row[0]) && row[2] === "Item Quick Entry"
			);
		assert.equal(rows.length, 4);
		const messages = Object.fromEntries(
			rows.map(([key, text]) => [key, text])
		);
		for (const key of keys) assert.ok(messages[key]);
		const { form, actions } = fixture(
			[
				field("item_code", { reqd: 1 }),
				field("valuation_rate", { allow_in_quick_entry: 1 }),
				field("custom_sku", { allow_in_quick_entry: 1 }),
			],
			true,
			(value, args, context) =>
				context === "Item Quick Entry" ? messages[value] : value
		);
		assert.deepEqual(
			Array.from(
				form.docfields.filter((f) => f.fieldtype === "Section Break"),
				(f) => f.label
			),
			keys.slice(0, 3).map((key) => messages[key])
		);
		form.render_dialog();
		assert.ok(
			actions.some(
				(action) => action.label === messages["Field Settings"]
			)
		);
	});
}

for (const mode of ["link", "callback", "skip_insert", "existing"]) {
	test(`multiple creation actions stay out of ${mode} entry`, () => {
		const { form, actions, context } = fixture([
			field("item_code", { reqd: 1 }),
		]);
		if (mode === "link") context.frappe._from_link = {};
		if (mode === "callback") form.after_insert = () => {};
		if (mode === "skip_insert") form.skip_insert = true;
		if (mode === "existing") form.doc.__islocal = 0;
		form.render_dialog();
		assert.deepEqual(
			actions.map((action) => action.label),
			["Field Settings"]
		);
	});
}
