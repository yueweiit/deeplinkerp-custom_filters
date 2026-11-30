// Run with node --test; exercises the real Frappe FilterArea without a database.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const app = path.resolve(__dirname, "../..");
const source = fs.readFileSync(
	path.join(app, "custom_filters/public/js/item_list.js"),
	"utf8"
);
const native = fs.readFileSync(
	path.join(app, "../frappe/frappe/public/js/frappe/list/base_list.js"),
	"utf8"
);
const tick = () => new Promise(setImmediate);
const native_list_filter = fs.readFileSync(
	path.join(app, "../frappe/frappe/public/js/frappe/list/list_filter.js"),
	"utf8"
);
const native_control = fs.readFileSync(
	path.join(
		app,
		"../frappe/frappe/public/js/frappe/form/controls/base_control.js"
	),
	"utf8"
);

function fixture(saved_filter_label = "Saved Filters") {
	let inserted = false;
	let control;
	let original_onloads = 0;
	const requests = [];
	let group_label = encodeURIComponent(saved_filter_label);
	let added_groups = 0;
	const button_text = { textContent: saved_filter_label };
	const toolbar = {
		find(selector) {
			const matches = selector.includes(`data-label="${group_label}"`);
			return {
				length: matches ? 1 : 0,
				attr(name, value) {
					if (matches) group_label = value;
					return this;
				},
				find() {
					return this;
				},
				contents() {
					return this;
				},
				first() {
					return matches ? [button_text] : [];
				},
			};
		},
	};
	const dom = () => ({
		addClass() {
			return this;
		},
		insertBefore() {
			inserted = true;
			return this;
		},
		remove() {
			return this;
		},
		attr() {
			return this;
		},
		append() {
			return this;
		},
		find() {
			return this;
		},
		appendTo() {
			return this;
		},
	});
	const context = vm.createContext({
		$: (selector) =>
			typeof selector === "string" &&
			selector.startsWith(".inner-group-button")
				? toolbar.find(selector)
				: dom(),
		__: (value) => (value === "Saved Filters" ? saved_filter_label : value),
		frappe: {
			provide() {},
			views: {},
			listview_settings: {
				Item: {
					onload() {
						original_onloads++;
					},
				},
			},
			call(request) {
				requests.push(request);
			},
			run_serially: async (tasks) => {
				for (const task of tasks) await task();
			},
			ui: {
				form: {
					make_control({ df, doc }) {
						control = Object.assign(
							Object.create(
								context.frappe.ui.form.Control.prototype
							),
							{
								df,
								doc,
								$wrapper: dom(),
								value: "",
								refresh() {},
								get_value() {
									return this.value;
								},
								set_input(value) {
									this.value = value || "";
								},
								validate(value) {
									return value;
								},
							}
						);
						return control;
					},
				},
			},
		},
	});
	vm.runInContext(native_control, context);
	vm.runInContext(
		native.slice(native.indexOf("class FilterArea {")) +
			"\nglobalThis.NativeFilterArea = FilterArea;",
		context
	);
	vm.runInContext(source, context);
	vm.runInContext(
		native_list_filter.replace(
			"export default class ListFilter",
			"globalThis.NativeListFilter = class ListFilter"
		),
		context
	);
	const list = {
		doctype: "Item",
		page: {
			inner_toolbar: toolbar,
			get_inner_group_button(label) {
				return toolbar.find(
					`.inner-group-button[data-label="${encodeURIComponent(
						label
					)}"]`
				);
			},
			get_or_add_inner_group_button(label) {
				if (!this.get_inner_group_button(label).length) {
					added_groups++;
					group_label = encodeURIComponent(label);
					button_text.textContent = label;
				}
				return this.get_inner_group_button(label);
			},
			wrapper: {
				find() {
					return { length: inserted ? 1 : 0 };
				},
			},
			fields_dict: {
				item_group: { $wrapper: dom() },
				name: {
					df: { fieldname: "name", condition: "like" },
					get_value: () => "",
					set_value: () => Promise.resolve(),
				},
			},
		},
		refreshes: 0,
		refresh() {
			this.refreshes++;
		},
	};
	const area = Object.create(context.NativeFilterArea.prototype);
	area.list_view = list;
	area.trigger_refresh = true;
	area.debounced_refresh_list_view = () => list.refresh();
	area.filter_list = {
		filters: [],
		get_filters() {
			return this.filters.filter((f) => f.field).map((f) => f.value);
		},
		get_filter(field) {
			return this.filters.find((f) => f.field && f.value[1] === field);
		},
		filter_exists(value) {
			return this.get_filters().some(
				(f) => JSON.stringify(f) === JSON.stringify(value)
			);
		},
		async add_filters(filters) {
			if (this.before_add) await this.before_add();
			for (const value of filters) {
				this.filters.push({
					field: {},
					value,
					remove() {
						this.field = null;
					},
				});
			}
		},
		apply() {},
		clear_filters() {
			this.filters = [];
		},
		update_filter_button() {},
	};
	list.filter_area = area;
	const onload = () => context.frappe.listview_settings.Item.onload(list);
	onload();
	return {
		update_saved_label(label) {
			context.NativeListFilter.prototype.update_active_filter_label.call(
				{},
				label
			);
		},
		get saved_label() {
			return button_text.textContent;
		},
		get added_groups() {
			return added_groups;
		},
		list,
		area,
		control,
		requests,
		onload,
		get original_onloads() {
			return original_onloads;
		},
		filters: () =>
			JSON.parse(JSON.stringify(area.filter_list.get_filters())),
	};
}

test("clear resets the visible group and native filters without adding an exact parent filter", async () => {
	const f = fixture();
	await f.control.set_value("Parent");
	await f.requests[0].callback({ message: ["Leaf 1", "Leaf 2"] });
	assert.deepEqual(f.filters(), [
		["Item", "item_group", "in", ["Leaf 1", "Leaf 2"]],
	]);
	assert.equal(f.area.get_standard_filters().length, 0);
	await f.area.clear();
	assert.equal(f.control.get_value(), "");
	assert.deepEqual(f.filters(), []);
	assert.equal(f.requests.length, 1);
});

test("reversed responses retain only the latest selected group", async () => {
	const f = fixture();
	await f.control.set_value("A");
	await f.control.set_value("B");
	await f.requests[1].callback({ message: ["B leaf"] });
	await f.requests[0].callback({ message: ["A leaf"] });
	assert.equal(f.control.get_value(), "B");
	assert.deepEqual(f.filters(), [["Item", "item_group", "in", ["B leaf"]]]);
});

for (const clear_all of [false, true]) {
	test(`late response stays cleared after ${
		clear_all ? "native clear" : "empty selection"
	}`, async () => {
		const f = fixture();
		await f.control.set_value("A");
		await (clear_all ? f.area.clear() : f.control.set_value(""));
		await f.requests[0].callback({ message: ["A leaf"] });
		assert.equal(f.control.get_value(), "");
		assert.deepEqual(f.filters(), []);
	});
}

for (const clear_all of [false, true]) {
	test(`pending native filter publication finishes before ${
		clear_all ? "clear" : "new selection"
	}`, async () => {
		const f = fixture();
		let release;
		f.area.filter_list.before_add = () =>
			new Promise((resolve) => {
				release = resolve;
			});
		await f.control.set_value("A");
		const publication = f.requests[0].callback({ message: ["A leaf"] });
		await tick();
		assert.equal(typeof release, "function");
		const change = clear_all ? f.area.clear() : f.control.set_value("B");
		f.area.filter_list.before_add = null;
		release();
		await publication;
		await change;
		if (!clear_all) await f.requests[1].callback({ message: ["B leaf"] });
		assert.deepEqual(
			f.filters(),
			clear_all ? [] : [["Item", "item_group", "in", ["B leaf"]]]
		);
	});
}

test("empty leaf result stays empty rather than returning all items", async () => {
	const f = fixture();
	await f.control.set_value("Empty parent");
	await f.requests[0].callback({ message: [] });
	assert.deepEqual(f.filters(), [
		["Item", "item_group", "=", "__no_leaf_item_group__"],
	]);
});

test("clear(false) preserves the native refresh flag and onload is idempotent", async () => {
	const f = fixture();
	const clear = f.area.clear;
	f.onload();
	assert.equal(f.area.clear, clear);
	assert.equal(f.original_onloads, 2);
	await f.control.set_value("A");
	const refreshes = f.list.refreshes;
	await f.area.clear(false);
	await f.requests[0].callback({ message: ["A leaf"] });
	assert.equal(f.list.refreshes, refreshes);
	assert.equal(f.area.trigger_refresh, true);
	assert.equal(f.control.get_value(), "");
	assert.deepEqual(f.filters(), []);
});

test("request generations are isolated between list instances", async () => {
	const first = fixture();
	const second = fixture();
	await first.control.set_value("A");
	await second.control.set_value("B");
	await first.area.clear();
	await second.requests[0].callback({ message: ["B leaf"] });
	assert.deepEqual(second.filters(), [
		["Item", "item_group", "in", ["B leaf"]],
	]);
});

for (const label of ["Saved Filters", "已保存的筛选器", "Filtros guardados"]) {
	test(`native clear label works and reuses the saved-filter menu in ${label}`, async () => {
		const f = fixture(label);
		assert.doesNotThrow(() => f.update_saved_label("Saved Filters"));
		await f.area.clear(false);
		assert.equal(f.saved_label, label);
		f.list.page.get_or_add_inner_group_button(label);
		assert.equal(f.added_groups, 0);
		assert.equal(f.saved_label, label);
	});
}

test("clear waits for pending native Link validation without restoring the old selection", async () => {
	const f = fixture();
	let release;
	f.control.validate = (value) =>
		value
			? new Promise((resolve) => {
					release = resolve;
			  })
			: value;
	const selection = f.control.set_value("A");
	await tick();
	assert.equal(f.control.inside_change_event, true);
	const clearing = f.area.clear(false);
	release("A");
	await selection;
	await clearing;
	assert.equal(f.control.get_value(), "");
	assert.equal(f.requests.length, 0);
	assert.deepEqual(f.filters(), []);
});

test("a rejected native validation can be cleared and followed by a valid selection", async () => {
	const f = fixture();
	await f.area.clear(false);
	f.control.value = "Invalid group";
	f.control.validate = (value) =>
		value === "Invalid group"
			? Promise.reject(new Error("validation request failed"))
			: value;
	await assert.rejects(
		f.control.set_value("Invalid group"),
		/validation request failed/
	);
	await f.area.clear(false);
	assert.equal(f.control.get_value(), "");
	assert.equal(f.control.inside_change_event, false);
	await f.control.set_value("B");
	assert.equal(f.requests.length, 1);
	await f.requests[0].callback({ message: ["B leaf"] });
	assert.deepEqual(f.filters(), [["Item", "item_group", "in", ["B leaf"]]]);
});

test("a new selection supersedes a clear waiting for native filter publication", async () => {
	const f = fixture();
	let release;
	f.area.filter_list.before_add = () =>
		new Promise((resolve) => {
			release = resolve;
		});
	await f.control.set_value("A");
	const publishing = f.requests[0].callback({ message: ["A leaf"] });
	await tick();
	const selectingB = f.control.set_value("B");
	await tick();
	const clearing = f.area.clear(false);
	await tick();
	const selectingC = f.control.set_value("C");
	f.area.filter_list.before_add = null;
	release();
	await Promise.all([publishing, selectingB, clearing, selectingC]);
	assert.equal(f.control.get_value(), "C");
	const latest = f.requests.find((r) => r.args.item_group === "C");
	assert.ok(latest);
	await latest.callback({ message: ["C leaf"] });
	assert.deepEqual(f.filters(), [["Item", "item_group", "in", ["C leaf"]]]);
});

test("a new selection immediately after clear remains the latest intent", async () => {
	const f = fixture();
	await f.control.set_value("A");
	const clearing = f.area.clear(false);
	const selecting = f.control.set_value("B");
	await Promise.all([clearing, selecting]);
	assert.equal(f.control.get_value(), "B");
	assert.equal(f.requests.at(-1).args.item_group, "B");
});

test("a duplicate blur does not invalidate the current leaf-group request", async () => {
	const f = fixture();
	await f.control.set_value("A");
	await f.control.set_value("A");
	assert.equal(f.requests.length, 1);
	await f.requests[0].callback({ message: ["A leaf"] });
	assert.deepEqual(f.filters(), [["Item", "item_group", "in", ["A leaf"]]]);
});

test("clear recovers when an in-flight native Link validation rejects", async () => {
	const f = fixture();
	let reject;
	f.control.value = "A";
	f.control.validate = (value) =>
		value === "A"
			? new Promise((resolve, reject_validation) => {
					reject = reject_validation;
			  })
			: value;
	const selection = f.control.set_value("A");
	const failure = assert.rejects(selection, /validation request failed/);
	await tick();
	const clearing = f.area.clear(false);
	reject(new Error("validation request failed"));
	await failure;
	await clearing;
	assert.equal(f.control.get_value(), "");
	assert.equal(f.control.inside_change_event, false);
	assert.deepEqual(f.filters(), []);
});

test("a later selection survives clear while earlier Link validation is pending", async () => {
	const f = fixture();
	let release;
	f.control.validate = (value) =>
		value === "A"
			? new Promise((resolve) => {
					release = resolve;
			  })
			: value;
	const selectingA = f.control.set_value("A");
	await tick();
	const clearing = f.area.clear(false);
	const selectingB = f.control.set_value("B");
	release("A");
	await Promise.all([selectingA, clearing, selectingB]);
	assert.equal(f.control.get_value(), "B");
	assert.deepEqual(
		f.requests.map((r) => r.args.item_group),
		["B"]
	);
	await f.requests[0].callback({ message: ["B leaf"] });
	assert.deepEqual(f.filters(), [["Item", "item_group", "in", ["B leaf"]]]);
});

test("the last selection survives repeated clears and an older same-group response", async () => {
	const f = fixture();
	await f.control.set_value("A");
	const first = f.area.clear(false);
	const second = f.area.clear(false);
	const selection = f.control.set_value("A");
	await Promise.all([first, second, selection]);
	assert.equal(f.control.get_value(), "A");
	assert.equal(f.requests.length, 2);
	await f.requests[1].callback({ message: ["Current leaf"] });
	await f.requests[0].callback({ message: ["Obsolete leaf"] });
	assert.deepEqual(f.filters(), [
		["Item", "item_group", "in", ["Current leaf"]],
	]);
});
