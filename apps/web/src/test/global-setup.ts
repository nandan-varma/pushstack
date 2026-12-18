import { acquireSuiteSlot } from "./suite-slot";

export default function setup(): Promise<() => Promise<void>> {
	return acquireSuiteSlot();
}
