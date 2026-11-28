export default {
  async fetch() {
    return new Response("Hello World", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
};
