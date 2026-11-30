(function () {
	const filter_fieldname = "item_group";
	const filter_wrapper_class = "custom-filters-item-group";
	let current_settings = wrap_item_list_settings(frappe.listview_settings["Item"] || {});

	Object.defineProperty(frappe.listview_settings, "Item", {
		configurable: true,
		get() {
			return current_settings;
		},
		set(settings) {
			current_settings = wrap_item_list_settings(settings || {});
		},
	});

	function wrap_item_list_settings(settings) {
		if (settings.__custom_filters_item_group_scope) {
			return settings;
		}

		const original_onload = settings.onload;
		settings.onload = function (listview) {
			if (original_onload) {
				original_onload(listview);
			}

			replace_item_group_filter(listview);
		};
		settings.__custom_filters_item_group_scope = true;

		return settings;
	}

	function replace_item_group_filter(listview, attempts = 0) {
		if (listview.page.wrapper.find(`.${filter_wrapper_class}`).length) {
			return;
		}

		const native_control = listview.page.fields_dict[filter_fieldname];
		if (!native_control) {
			if (attempts < 10) {
				setTimeout(() => replace_item_group_filter(listview, attempts + 1), 100);
			}
			return;
		}

		const $replacement = $("<div>")
			.addClass(`form-group frappe-control input-max-width col-md-2 ${filter_wrapper_class}`)
			.insertBefore(native_control.$wrapper || native_control.wrapper);

		$(native_control.$wrapper || native_control.wrapper).remove();
		delete listview.page.fields_dict[filter_fieldname];

		const $control_parent = $("<div>");
		const state = {
			request_id: 0,
			update: Promise.resolve(),
			control_update: Promise.resolve(),
		};
		const control = frappe.ui.form.make_control({
			parent: $control_parent,
			doc: {},
			df: {
				fieldtype: "Link",
				fieldname: filter_fieldname,
				label: __("物料组"),
				options: "Item Group",
				placeholder: __("物料组"),
			},
			render_input: true,
		});

		control.refresh();
		style_as_standard_filter($replacement, control);
		const restore_saved_filter_label = preserve_saved_filter_group(listview.page);
		const original_control_update = control.validate_and_set_in_model;
		async function update_control(args) {
			try {
				return await original_control_update.apply(control, args);
			} finally {
				// Native validation leaves this guard set when its request rejects.
				// Release it only after that operation settles; validation still runs.
				control.inside_change_event = false;
			}
		}
		control.validate_and_set_in_model = function (...args) {
			// A duplicate blur must not invalidate an outstanding scope request.
			if (state.value === args[0] && !args[2]) return state.control_update;
			const request_id = ++state.request_id;
			state.value = args[0];
			const update = async () => {
				if (request_id !== state.request_id) return;
				try {
					await update_control(args);
					if (request_id !== state.request_id) return;
					return await apply_item_group_scope_filter(
						listview,
						this.get_value(),
						state,
						request_id
					);
				} catch (error) {
					if (request_id === state.request_id) delete state.value;
					throw error;
				}
			};
			state.control_update = state.control_update.then(update, update);
			return state.control_update;
		};

		// This scope control stays outside fields_dict so Frappe does not also
		// generate an exact parent-group filter alongside the leaf-group filter.
		const original_clear = listview.filter_area.clear;
		listview.filter_area.clear = function (...args) {
			const request_id = ++state.request_id;
			state.value = "";
			const clear = async () => {
				// Keep native validation and filter mutations in order. A selection
				// made after this clear owns the input and runs after native clear.
				if (request_id === state.request_id) await update_control(["", null, true]);
				return queue_filter_update(state, () => original_clear.apply(this, args));
			};
			state.control_update = state.control_update.then(clear, clear);
			return state.control_update.then(() => restore_saved_filter_label?.());
		};
	}

	function preserve_saved_filter_group(page) {
		const canonical = "Saved Filters";
		const translated = __(canonical);
		if (translated === canonical || !page.get_inner_group_button) return;

		// Native ListFilter looks up an English identity even in translated Desk.
		// Alias this page's group methods so repeated menu refreshes reuse it.
		const normalize = () =>
			page.inner_toolbar
				.find(`.inner-group-button[data-label="${encodeURIComponent(translated)}"]`)
				.attr("data-label", encodeURIComponent(canonical));
		normalize();
		for (const name of ["get_inner_group_button", "get_or_add_inner_group_button"]) {
			const original = page[name];
			page[name] = function (label, ...args) {
				if (label !== canonical && label !== translated)
					return original.call(this, label, ...args);
				normalize();
				const group = original.call(this, canonical, ...args);
				const text = group.find("button").contents().first()[0];
				if (text?.textContent.trim() === canonical) text.textContent = translated;
				return group;
			};
		}
		return () => page.get_inner_group_button(canonical);
	}

	function style_as_standard_filter($replacement, control) {
		$replacement
			.attr("data-fieldtype", "Link")
			.attr("data-fieldname", filter_fieldname)
			.attr("data-original-title", __("物料组"));

		control.$wrapper.find(".link-field").appendTo($replacement);
		$replacement.find(".form-control").addClass("input-xs");
		$replacement.append(`<span class="tooltip-content">${filter_fieldname}</span>`);
	}

	function queue_filter_update(state, update) {
		// Serialize native async filter mutations as well as the HTTP responses.
		state.update = state.update.then(update, update);
		return state.update;
	}

	function apply_item_group_scope_filter(listview, item_group, state, request_id) {
		return queue_filter_update(state, async () => {
			if (request_id !== state.request_id) return;
			await listview.filter_area.remove(filter_fieldname);
			if (request_id !== state.request_id) return;

			if (!item_group) {
				return listview.refresh();
			}

			frappe.call({
				method: "custom_filters.custom_filters.item_group.get_leaf_item_groups",
				args: {
					item_group: item_group,
				},
				callback(r) {
					return queue_filter_update(state, () => {
						if (request_id !== state.request_id) return;
						const leaf_groups = r.message || [];
						const filter = leaf_groups.length
							? ["Item", filter_fieldname, "in", leaf_groups]
							: ["Item", filter_fieldname, "=", "__no_leaf_item_group__"];
						return listview.filter_area.add([filter]);
					});
				},
			});
		});
	}
})();
