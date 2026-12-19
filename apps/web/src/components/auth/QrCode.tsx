import { encode } from "uqr";

/** A QR code drawn as one SVG path from the encoded module matrix. */
export function QrCode({ value, label }: { value: string; label: string }) {
	const { data, size } = encode(value, { border: 2 });
	let path = "";
	data.forEach((row, y) => {
		row.forEach((dark, x) => {
			if (dark) path += `M${x} ${y}h1v1h-1z`;
		});
	});
	return (
		<svg
			viewBox={`0 0 ${size} ${size}`}
			role="img"
			aria-label={label}
			className="size-44 rounded-lg bg-white p-1"
			shapeRendering="crispEdges"
		>
			<path d={path} fill="#000" />
		</svg>
	);
}
