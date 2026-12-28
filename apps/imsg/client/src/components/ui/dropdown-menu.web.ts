import { createElement, Fragment, type JSX } from "react";

import { deferred } from "@/components/deferred";

import type { DropdownMenuProps } from "./dropdown";

const Listbox = deferred(() => import("./dropdown-listbox").then((m) => m.DropdownListbox), () => createElement(Fragment), undefined, true);

/** Loads right after the first paint: no menu opens before the page has drawn, so its code stays out of the first visit. */
export const DropdownMenu = Listbox as <T extends string | number>(props: DropdownMenuProps<T>) => JSX.Element;
/** For a press: asks again if that first load failed or stayed silent. */
export const loadDropdownMenu = (): Promise<unknown> => Listbox.demand();
