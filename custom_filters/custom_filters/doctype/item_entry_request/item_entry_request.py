from frappe.model.document import Document


class ItemEntryRequest(Document):
	"""Internal receipt committed atomically with a newly created Item."""
