import fp from "fastify-plugin";
import { type FastifyInstance, type FastifyPluginAsync } from "fastify";

const RELEASE_ENDPOINT_PATTERN = /^(?:\/v1)?\/sessions\/(?:[^/?#]+\/)?release\/?$/;

function isReleaseEndpoint(url: string): boolean {
  const pathname = url.split("?", 1)[0];
  return RELEASE_ENDPOINT_PATTERN.test(pathname);
}

const customBodyParser: FastifyPluginAsync = async (fastify: FastifyInstance) => {
  fastify.addContentTypeParser(
    "application/json",
    { parseAs: "buffer" },
    function (req, body, done) {
      try {
        switch (true) {
          case isReleaseEndpoint(req.url):
            // Skip parsing for release endpoints
            done(null, null);
            break;

          default:
            // Parse JSON for all other requests
            done(null, JSON.parse(body.toString()));
        }
      } catch (error) {
        done(Object.assign(error as Error, { statusCode: 400 }), undefined);
      }
    },
  );
};

export default fp(customBodyParser, { name: "custom-body-parser" });
