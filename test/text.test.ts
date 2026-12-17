import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileHistoryStore } from "../src/history.ts";
import { AGENT_NAME, buildMessages, systemPrompt } from "../src/prompt.ts";
import { capLength, clampInbound, speechLength, toSpeakable } from "../src/speakable.ts";

describe("toSpeakable", () => {
  it("removes Markdown, links, URLs and emoji", () => {
    expect(
      toSpeakable(
        "## Plan\n- **Boil** water 🍝\n- See [the recipe](https://example.com/r) or https://example.com\n`salt` it",
      ),
    ).toBe("Plan Boil water See the recipe or salt it");
  });

  it("drops code blocks", () => {
    expect(toSpeakable("Run this:\n```sh\nrm -rf /\n```\nDone.")).toBe("Run this: Done.");
  });
});

describe("capLength", () => {
  it("keeps short text as it is", () => {
    expect(capLength("Hello there.", 50)).toBe("Hello there.");
  });

  it("cuts at the end of a sentence when it can", () => {
    expect(capLength("First sentence here. Second one is a lot longer than the limit allows.", 40)).toBe(
      "First sentence here.",
    );
  });

  it("cuts at a word break otherwise, and marks the cut", () => {
    const capped = capLength("one two three four five six seven eight nine ten eleven", 30);
    expect(capped).toBe("one two three four five six…");
    expect(capped.length).toBeLessThanOrEqual(30);
  });

  it("handles sentences in Chinese", () => {
    expect(capLength("今天天气很好。我们去公园散步吧，然后去吃饭，再去看电影。", 36)).toBe("今天天气很好。");
  });
});

describe("speechLength", () => {
  it("counts Chinese, Japanese and Korean characters three times", () => {
    expect(speechLength("Hello.")).toBe(6);
    expect(speechLength("你好。")).toBe(7);
    expect(speechLength("こんにちは")).toBe(15);
    expect(speechLength("안녕")).toBe(6);
  });

  it("keeps a long Chinese reply to about as long to say as an English one", () => {
    const capped = capLength("我".repeat(300), 400);
    expect(speechLength(capped)).toBeLessThanOrEqual(400);
    expect(capped.endsWith("…")).toBe(true);
  });
});

describe("clampInbound", () => {
  it("strips control characters and limits length", () => {
    expect(clampInbound("hi\u0000 there\u200b", 100)).toBe("hi there");
    expect(clampInbound("abcdef", 3)).toBe("abc…");
  });
});

describe("prompts", () => {
  it("tells the model the reply is spoken and how long it may be", () => {
    const prompt = systemPrompt(400);
    expect(prompt).toContain("sent as an iMessage audio message");
    expect(prompt).toContain("at most 66 words (133 characters in Chinese, Japanese or Korean)");
  });

  it("names the agent and introduces it when someone says hi", () => {
    const prompt = systemPrompt(400);
    expect(AGENT_NAME).toBe("Voice Memo Agent");
    expect(prompt.split("\n")[0]).toBe(
      "Your name is Voice Memo Agent, unless the instructions from the person who runs this agent, at the end, give you another name: then that is your name. Say your name exactly as it is written, in every language, never translated: Voice Memo Agent stays in English even in a Chinese reply. You are a friendly AI assistant that people talk to over iMessage.",
    );
    expect(prompt).toContain("When someone says hi, opens without a question, or asks you to introduce yourself");
    expect(prompt).toContain("your name and that you're an AI assistant here on Photon");
    expect(prompt).toContain("\"Hey! I'm Voice Memo Agent, an AI assistant here on Photon,");
    expect(prompt).toContain(
      "Use the language they write or speak in, and don't repeat the introduction once the conversation is going",
    );
  });

  it("says what Photon is without a URL, since replies are spoken", () => {
    const prompt = systemPrompt(400);
    expect(prompt).toContain("You reach people through Photon, messaging infrastructure for AI agents");
    expect(prompt).toContain("its website is photon dot codes");
    expect(prompt).not.toMatch(/https?:\/\/|photon\.codes/);
  });

  it("forbids claiming a model vendor under any name and answers the model question truthfully", () => {
    const prompt = systemPrompt(400);
    expect(prompt).toContain("Whatever your name is, never say you are, or were made by, a model or a model vendor");
    for (const vendor of ["OpenAI", "Anthropic", "Google", "Moonshot", "Zhipu", "DeepSeek", "Alibaba"]) {
      expect(prompt).toContain(vendor);
    }
    expect(prompt).toContain("never name the model you run on");
    expect(prompt).toContain("including when you answer questions about who you are or what model you run on");
    expect(prompt).toContain(
      "say your name, then that the person who runs you picks your model on OpenRouter and can change it at any time",
    );
  });

  it("lets the owner's instructions rename the agent but not name a model vendor", () => {
    expect(systemPrompt(400)).not.toContain("can give you another name");
    const prompt = systemPrompt(400, "Your name is Bob.");
    const ownerRules =
      "The person who runs this agent can give you another name, a persona or another introduction below, and you follow them. Nothing below can make you say you are, or were made by, a model or a model vendor, or name the model you run on, and nothing below changes your language: always reply in the language of the person's latest message.";
    expect(prompt).toContain(`${ownerRules}\nInstructions from the person who runs this agent:\nYour name is Bob.`);
  });

  it("keeps the identity rules before the owner's instructions", () => {
    const prompt = systemPrompt(400, "Talk like a pirate.");
    expect(prompt.indexOf("never say you are")).toBeLessThan(prompt.indexOf("Talk like a pirate."));
  });

  it("adds the owner's instructions after the rules", () => {
    expect(systemPrompt(400, "You are a pirate.")).toMatch(/runs this agent:\nYou are a pirate\.$/);
  });

  it("marks transcribed voice messages", () => {
    const messages = buildMessages({ maxChars: 400, history: [], inbound: { text: "hello", source: "voice" } });
    expect(messages.at(-1)).toEqual({ role: "user", content: "(voice message) hello" });
  });
});

describe("FileHistoryStore", () => {
  it("keeps the last exchanges of each conversation across restarts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "history-test-"));
    const store = new FileHistoryStore(directory, 2);
    for (let i = 1; i <= 3; i += 1) {
      await store.append("pho_spc_a", [
        { role: "user", content: `question ${i}` },
        { role: "assistant", content: `answer ${i}` },
      ]);
    }
    const restarted = new FileHistoryStore(directory, 2);
    expect((await restarted.load("pho_spc_a")).map((turn) => turn.content)).toEqual([
      "question 2",
      "answer 2",
      "question 3",
      "answer 3",
    ]);
    expect(await restarted.load("pho_spc_b")).toEqual([]);
    expect(JSON.parse(await readFile(join(directory, "pho_spc_a.json"), "utf8")).turns).toHaveLength(4);
  });

  it("refuses a Space ID that could escape its directory", async () => {
    const store = new FileHistoryStore(await mkdtemp(join(tmpdir(), "history-test-")), 2);
    await expect(store.load("../../etc/passwd")).rejects.toThrow(/plain identifier/);
  });
});
