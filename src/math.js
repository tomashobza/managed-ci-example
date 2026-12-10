export function add(a, b) {
	return a + b;
}

export function average(values) {
	if (values.length === 0) throw new Error('average of an empty list');
	return values.reduce(add, 0) / values.length;
}
