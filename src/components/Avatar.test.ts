import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  BotAvatar,
  InitialsAvatar,
  MausAvatar,
  resolveBotAvatarOutcome,
  type BotAvatarProps,
  type MausAvatarProps,
} from "./Avatar";
import { companionHead } from "./mascot-companion";

const render = (props: Partial<MausAvatarProps>) =>
  renderToStaticMarkup(createElement(MausAvatar, { color: "green", animated: false, ...props }));

const renderBot = (bot: Partial<BotAvatarProps["bot"]>) =>
  renderToStaticMarkup(
    createElement(BotAvatar, { bot: { color: "green", ...bot }, animated: false }),
  );

describe("MausAvatar body", () => {
  it("新建、已有及银色默认头像均使用带双手和眼睛的小伙伴", () => {
    for (const markup of [render({}), renderBot({ mascotBody: "cursor" }), renderBot({ color: "chrome" }), renderBot({ mascotMaterial: "matte" })]) {
      expect(markup).toContain(companionHead);
      expect(markup).toContain("data-companion-head");
      expect(markup).toContain("data-companion-chest");
      expect(markup.match(/data-companion-hand=/g)).toHaveLength(2);
      expect(markup).not.toContain("<image");
    }
  });

  it("小头像简化高光，保留两只眼睛和自定义前景色", () => {
    const small = render({ size: 24 });
    expect(small).not.toContain("-iris");
    expect(small).toContain("data-companion-head");
    expect(render({ size: 96 })).toContain("-iris");
    expect(render({ size: 96, faceColor: "white" })).not.toContain("-iris");
  });

  it("draws every shape but the flat cursor with the Open Bot Avatar engine", () => {
    expect(render({ bodyId: "star" })).toContain('data-object-body="star"');
    expect(render({ bodyId: "circle" })).toContain('data-object-body="circle"');
    expect(render({})).not.toContain("data-object-body");
    expect(render({ bodyId: "cursor" })).not.toContain("data-object-body");
  });

  it("金属与绒毛材质仍由原材质引擎渲染", () => {
    for (const material of ["metallic", "fluffy"] as const) {
      expect(render({ bodyId: "cursor", material })).toContain('data-object-body="cursor"');
      expect(renderBot({ mascotMaterial: material })).toContain('data-object-body="cursor"');
    }
    expect(render({ material: "matte" }), "a decorative mascot has no body to finish").not.toContain("data-object-body");
  });

  it("paints the cursor in a gradient of its custom colour", () => {
    const stops = (markup: string) => [...markup.matchAll(/stop-color="([^"]+)"/g)].map((m) => m[1]);
    expect(stops(render({ bodyColor: "#123456" }))).toContain("#123456");
    expect(stops(render({ bodyColor: "not a colour" }))).not.toContain("not a colour");
  });

  it("falls back to the cursor for an unknown body", () => {
    // SAFETY: "hexagram" is deliberately not a MascotBodyId, to exercise the runtime fallback for persisted or streamed
    // data.
    expect(render({ bodyId: "hexagram" as MausAvatarProps["bodyId"] })).toContain(
      companionHead,
    );
  });

  it("paints the cursor with the per-bot gradient, never a flat black fill", () => {
    const markup = render({});
    expect(markup).not.toContain('fill="#000000"');
    expect(markup).not.toContain("{{GRADIENT}}");
    expect(markup).toContain("url(#");
  });
});

describe("mascot facial feature colors", () => {
  it.each(["white", "black"] as const)("uses %s for both eyes and mouth on every body type", (mascotFaceColor) => {
    const ink = mascotFaceColor === "white" ? "#ffffff" : "#000000";
    for (const mascotBody of ["cursor", "pumpkin", "vampire"] as const) {
      for (const color of ["green", "chrome"] as const) {
        const markup = renderBot({ color, mascotBody, mascotFaceColor });
        expect(markup).toContain(`fill="${ink}"`);
        expect(markup).toContain(`stroke="${ink}"`);
        expect(markup).not.toContain('visibility="hidden"');
      }
    }
  });

  it("未指定前景色时保留材质和节日面具，默认眼睛使用独立高光", () => {
    expect(renderBot({ color: "chrome", mascotFaceColor: null })).toContain('stroke="#1E2833"');
    const festival = renderBot({ mascotBody: "ghost" });
    expect(festival).toContain("<mask");
    expect(festival).not.toMatch(/stroke="#(?:ffffff|0d0a10)"/);
    expect(renderBot({})).toContain("-iris");
  });

  it("does not paint features over an uploaded image", () => {
    const markup = renderBot({ mascotFaceColor: "black", avatarUrl: "/api/attachments/photo.png", avatarCrop: "circle" });
    expect(markup).toContain("<img");
    expect(markup).not.toContain("<svg");
  });
});

describe("BotAvatar's two avatar outcomes", () => {
  it("zooms and positions a custom image inside its crop", () => {
    const markup = renderBot({
      avatarUrl: "/api/attachments/cat.webp",
      avatarCrop: "circle",
      avatarZoom: 2,
      avatarFocusX: 0.25,
      avatarFocusY: 0.75,
    });
    expect(markup).toContain("scale(2)");
    expect(markup).toContain("25% 75%");
    expect(markup).toContain("border-radius:50%");
  });

  it("renders a flat cropped image for circle/rounded/square, with no mascot at all", () => {
    const markup = renderBot({ avatarUrl: "/api/attachments/cat.webp", avatarCrop: "circle" });
    expect(markup).toContain("<img");
    expect(markup).not.toContain("<svg");
  });

  it("shows the image as it is, with no mascot face painted on it", () => {
    const markup = renderBot({ avatarUrl: "/api/attachments/cat.webp", avatarCrop: "square" });
    expect(markup).toContain("border-radius:0");
    expect(markup).toContain("<img");
    expect(markup).not.toContain("<image");
    expect(markup).not.toContain("radialGradient");
  });

  it("renders the gradient mascot when the crop is mascot, image or not", () => {
    const markup = renderBot({ avatarUrl: "/api/attachments/cat.webp", avatarCrop: "mascot" });
    expect(markup).not.toContain("<img");
    expect(markup).toContain("<svg");
  });

  it("falls back to the gradient mascot when a flat crop has no valid image", () => {
    const markup = renderBot({ avatarUrl: undefined, avatarCrop: "circle" });
    expect(markup).not.toContain("<img");
    expect(markup).toContain("<svg");
  });
});

describe("theme hooks on faces", () => {
  it("marks a bot's picture, its gradient, carved and object mascots, and leaves a decorative mascot unmarked", () => {
    expect(renderBot({ avatarUrl: "/api/attachments/a.png", avatarCrop: "circle" })).toMatch(/<span data-avatar="picture" data-avatar-kind="bot"/);
    expect(renderBot({})).toMatch(/<span data-avatar="mascot" data-avatar-kind="bot"/);
    expect(renderBot({ mascotBody: "ghost" })).toMatch(/<span data-avatar="mascot" data-avatar-kind="bot"/);
    expect(renderBot({ mascotBody: "obj-ghost" })).toMatch(/<span data-avatar="mascot" data-avatar-kind="bot"/);
    expect(render({})).not.toContain("data-avatar");
  });

  it("says which state a bot's custom picture is in, so a theme can show it", () => {
    const picture = (state?: MausAvatarProps["state"]) => renderToStaticMarkup(createElement(BotAvatar, {
      bot: { color: "green", avatarUrl: "/api/attachments/a.png", avatarCrop: "circle" }, animated: false, ...(state ? { state } : {}),
    }));
    expect(picture("working")).toMatch(/data-avatar="picture"[^>]*data-bot-state="working"/);
    expect(picture("thinking")).toContain('data-bot-state="thinking"');
    expect(picture(), "a picture with no state is idle").toContain('data-bot-state="idle"');
  });

  it("marks the person's picture and their initials", () => {
    expect(renderToStaticMarkup(createElement(InitialsAvatar, { initials: "AL", avatarUrl: "/api/attachments/me.png" }))).toMatch(/<img data-avatar="picture" data-avatar-kind="person"/);
    expect(renderToStaticMarkup(createElement(InitialsAvatar, { initials: "AL" }))).toMatch(/<div data-avatar="initials" data-avatar-kind="person"/);
  });
});

describe("resolveBotAvatarOutcome", () => {
  // imageFailed is set by the <img>'s onError, which renderToStaticMarkup never fires, so the decision is a pure
  // function.
  it("falls back to the gradient mascot for an image that failed to load", () => {
    expect(
      resolveBotAvatarOutcome({ avatarCrop: "circle", hasUrl: true, imageFailed: true }),
    ).toBe("gradientMascot");
  });

  it("renders a good flat image flat", () => {
    expect(
      resolveBotAvatarOutcome({ avatarCrop: "rounded", hasUrl: true, imageFailed: false }),
    ).toBe("flatImage");
  });

  it("keeps the mascot crop on the gradient mascot even with a loaded image", () => {
    expect(
      resolveBotAvatarOutcome({ avatarCrop: "mascot", hasUrl: true, imageFailed: false }),
    ).toBe("gradientMascot");
  });

  it("falls back to the gradient mascot when there is no image at all", () => {
    expect(
      resolveBotAvatarOutcome({ avatarCrop: "square", hasUrl: false, imageFailed: false }),
    ).toBe("gradientMascot");
  });
});
