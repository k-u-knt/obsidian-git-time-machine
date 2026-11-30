/** The flags of Obsidian's `Platform` that decide whether Time Machine can run here. */
export interface PlatformFlags {
  /** True on a phone or tablet, and in Obsidian's mobile emulation on a desktop. */
  isMobile: boolean;
  isIosApp: boolean;
  isPhone: boolean;
}

/**
 * The name of the mobile device in use, or null on a desktop. Time Machine runs the git program, which exists
 * only on a desktop, so a non-null result means "history is not available on this device".
 */
export function mobileDeviceName(p: PlatformFlags): string | null {
  if (!p.isMobile) return null;
  if (p.isIosApp) return p.isPhone ? "iPhone" : "iPad";
  return p.isPhone ? "this phone" : "this tablet";
}
