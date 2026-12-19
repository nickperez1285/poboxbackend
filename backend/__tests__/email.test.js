describe("email templates", () => {
  it("links both logos to the frontend homepage", () => {
    jest.resetModules();
    process.env.FRONTEND_URL = "https://porchpobox.com";
    const { htmlEmail } = require("../lib/email");

    const html = htmlEmail("<p>Test email</p>");
    expect(html.match(/href="https:\/\/porchpobox\.com"/g)).toHaveLength(2);
    expect(html).toContain(
      'src="https://porchpobox.com/porchlogo.png"',
    );
    expect(html).toContain('src="https://porchpobox.com/logo.png"');
  });
});
