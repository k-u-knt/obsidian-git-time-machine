import { describe, expect, it } from "vitest";
import { mobileDeviceName } from "../src/platform";

describe("mobileDeviceName", () => {
  it("is null on a desktop", () => expect(mobileDeviceName({ isMobile: false, isIosApp: false, isPhone: false })).toBeNull());
  it("names an iPhone", () => expect(mobileDeviceName({ isMobile: true, isIosApp: true, isPhone: true })).toBe("iPhone"));
  it("names an iPad", () => expect(mobileDeviceName({ isMobile: true, isIosApp: true, isPhone: false })).toBe("iPad"));
  it("does not call an Android phone an iPhone", () => expect(mobileDeviceName({ isMobile: true, isIosApp: false, isPhone: true })).toBe("this phone"));
  it("names other tablets", () => expect(mobileDeviceName({ isMobile: true, isIosApp: false, isPhone: false })).toBe("this tablet"));
});
