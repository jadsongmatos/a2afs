// What ndb says of this computer, the way Plan 9's ndbipinfo finds it: an attribute that the
// computer's own entry does not have is inherited from the networks that contain it, the smallest
// first. So one line says something of a whole network, and a computer only says where it differs:
//
//	ipnet=office ip=192.168.1.0 ipmask=255.255.255.0
//		a2a=coordinator-lab
//	sys=laptop ip=192.168.1.7
//		a2a=coordinator
import { BlockList, isIP } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import { attrValue, attrValues, type Entry } from "./ndb.ts";

/** This computer, as ndb entries name it: sys= or dom=, and ip=. */
export interface Machine {
	names: string[];
	ips: string[];
}

export function thisMachine(): Machine {
	const host = hostname();
	return {
		names: [...new Set([host, host.split(".")[0]!])],
		ips: Object.values(networkInterfaces()).flatMap((nets) => (nets ?? []).map((n) => n.address.split("%")[0]!)),
	};
}

/**
 * The length of a network's prefix, from ipmask=: 255.255.255.0, or /24. Plan 9 writes a slash for
 * the 128 bits of IPv6, where IPv4's are the last 32, so /120 is IPv4's /24 too. Without ipmask=,
 * an IPv4 network has the mask of its class, as in libndb.
 */
function prefix(ip: string, mask: string | undefined): number | undefined {
	const v4 = isIP(ip) === 4;
	if (mask === undefined) {
		if (!v4) return undefined;
		const first = Number(ip.split(".")[0]);
		return first < 128 ? 8 : first < 192 ? 16 : 24;
	}
	const slash = /^\/(\d{1,3})$/.exec(mask);
	if (slash) {
		const n = Number(slash[1]);
		if (!v4) return n <= 128 ? n : undefined;
		return n <= 32 ? n : n >= 96 && n <= 128 ? n - 96 : undefined;
	}
	if (!v4 || isIP(mask) !== 4) return undefined;
	const bits = mask
		.split(".")
		.map((b) => Number(b).toString(2).padStart(8, "0"))
		.join("");
	return /^1*0*$/.test(bits) ? bits.lastIndexOf("1") + 1 : undefined;
}

/** `attr` for the computer `me`: from its own entry, else from the smallest network it is in that has it. */
export function inherited(entries: readonly Entry[], me: Machine, attr: string): string | undefined {
	const nets: { bits: number; val: string }[] = [];
	for (const e of entries) {
		const val = attrValue(e, attr);
		if (val === undefined) continue;
		if (attrValue(e, "ipnet") === undefined) {
			const mine =
				attrValues(e, "ip").some((ip) => me.ips.includes(ip)) ||
				[...attrValues(e, "sys"), ...attrValues(e, "dom")].some((n) => me.names.includes(n));
			if (mine) return val;
			continue;
		}
		const ip = attrValue(e, "ip") ?? "";
		const family = isIP(ip);
		const bits = family ? prefix(ip, attrValue(e, "ipmask")) : undefined;
		if (bits === undefined) continue;
		const net = new BlockList();
		const type = family === 4 ? "ipv4" : "ipv6";
		net.addSubnet(ip, bits, type);
		if (me.ips.some((a) => isIP(a) === family && net.check(a, type))) nets.push({ bits, val });
	}
	return nets.sort((a, b) => b.bits - a.bits)[0]?.val;
}
