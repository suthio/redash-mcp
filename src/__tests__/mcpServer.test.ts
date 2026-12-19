import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, type Transport } from "@modelcontextprotocol/server";
import { jest } from "@jest/globals";
import { createRedashMcpServer, startStdioServer, toolDefinitions } from "../index.js";
import { PACKAGE_VERSION } from "../packageInfo.js";
import { getRedashClient } from "../redashClient.js";
import { CLIENT_VERSION_MATRIX } from "./clientFixtures.js";
import { MAX_TOOL_INPUT_ELEMENTS } from "../inputLimits.js";

const redashClient = getRedashClient();

describe("Redash MCP server", () => {
  let consoleErrorSpy: jest.SpiedFunction<typeof console.error>;

  beforeEach(() => {
    consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("defines all 67 public tools", () => {
    expect(toolDefinitions).toHaveLength(67);
  });

  it.each([MAX_TOOL_INPUT_ELEMENTS - 1, MAX_TOOL_INPUT_ELEMENTS, MAX_TOOL_INPUT_ELEMENTS + 1])(
    "bounds tool arguments at %i elements before calling Redash",
    async (elements) => {
      const create = jest.spyOn(redashClient, "createWidget").mockResolvedValue({
        id: 1, dashboard_id: 1, width: 1, options: {},
      });
      const connection = await connectDirectClient();
      try {
        // Three top-level keys plus the options record's keys.
        const options = Object.fromEntries(Array.from({ length: elements - 3 }, (_, i) => [`k${i}`, i]));
        const result = await connection.client.callTool({
          name: "create_widget", arguments: { dashboard_id: 1, width: 1, options },
        });
        expect(result.isError === true).toBe(elements > MAX_TOOL_INPUT_ELEMENTS);
        expect(create).toHaveBeenCalledTimes(elements > MAX_TOOL_INPUT_ELEMENTS ? 0 : 1);
      } finally { await connection.close(); }
    },
  );

  it("allows a 1,000-widget bulk layout with every supported position field", async () => {
    const widgets = Array.from({ length: 1_000 }, (_, id) => ({
      id, dashboard_id: 1, width: 1, text: "", options: {},
    }));
    jest.spyOn(redashClient, "getDashboard").mockResolvedValue({
      id: 1, name: "Layout", slug: "layout", tags: [], widgets,
      is_archived: false, is_draft: false, dashboard_filters_enabled: false,
      created_at: "2026-01-01", updated_at: "2026-01-01", version: 1,
    });
    const update = jest.spyOn(redashClient, "updateWidget").mockImplementation(async (id, data) => ({
      ...widgets[id], ...data,
    }));
    const connection = await connectDirectClient();
    try {
      const result = await connection.client.callTool({
        name: "update_dashboard_layout",
        arguments: { dashboardId: 1, widgets: widgets.map(({ id }) => ({
          widgetId: id, position: { col: 0, row: id, sizeX: 6, sizeY: 3, autoHeight: false },
        })) },
      });
      expect(result.isError).not.toBe(true);
      expect(update).toHaveBeenCalledTimes(1_000);
    } finally { await connection.close(); }
  });

  it("advertises the published package version", async () => {
    const manifest = JSON.parse(
      readFileSync(resolve(process.cwd(), "package.json"), "utf8"),
    ) as { version: string };
    const connection = await connectDirectClient();

    try {
      expect(PACKAGE_VERSION).toBe(manifest.version);
      expect(connection.client.getServerVersion()).toMatchObject({
        name: "redash-mcp",
        version: PACKAGE_VERSION,
      });
    } finally {
      await connection.close();
    }
  });

  it("registers every defined tool with descriptions and Zod-generated input schemas", async () => {
    const connection = await connectDirectClient();

    try {
      const result = await connection.client.listTools();
      expect(result.tools).toHaveLength(toolDefinitions.length);

      const getQuery = result.tools.find((tool) => tool.name === "get_query");
      expect(getQuery?.description).toBe("Get details of a specific query");
      expect(getQuery?.inputSchema).toMatchObject({
        type: "object",
        properties: {
          queryId: {
            description: "ID of the query to get",
          },
        },
        required: ["queryId"],
      });

      const listQueries = result.tools.find((tool) => tool.name === "list_queries");
      expect(listQueries?.inputSchema).toMatchObject({
        properties: {
          page: { description: "Page number (starts at 1)" },
          pageSize: { description: "Number of results per page" },
          q: { description: "Search query" },
        },
      });

      const getSchema = result.tools.find((tool) => tool.name === "get_schema");
      expect(getSchema?.inputSchema).toMatchObject({
        properties: {
          pageSize: {
            default: 25,
            maximum: 100,
            description: "Number of tables per page (max 100)",
          },
        },
      });
      expect(getSchema?.inputSchema).not.toHaveProperty("properties.location");
      expect(getSchema?.description).toContain(
        "Query Results data sources are unsupported because their tables are created dynamically",
      );
    } finally {
      await connection.close();
    }
  });

  it("uses Zod coercion before invoking a tool handler", async () => {
    const getQuerySpy = jest.spyOn(redashClient, "getQuery").mockResolvedValue({
      id: 42,
      name: "Revenue",
    } as never);
    const connection = await connectDirectClient();

    try {
      const result = await connection.client.callTool({
        name: "get_query",
        arguments: { queryId: "42" },
      });

      expect(result.isError).not.toBe(true);
      expect(getQuerySpy).toHaveBeenCalledWith(42);
    } finally {
      await connection.close();
    }
  });

  it("defaults alert selector to first on create_alert unless given", async () => {
    const createAlertSpy = jest.spyOn(redashClient, "createAlert").mockResolvedValue({ id: 1 } as never);
    const connection = await connectDirectClient();
    const options = { column: "c", op: ">", value: 1, custom_body: "{{QUERY_RESULT_VALUE}}" };

    try {
      await connection.client.callTool({ name: "create_alert", arguments: { name: "a", query_id: 1, options } });
      await connection.client.callTool({
        name: "create_alert",
        arguments: { name: "b", query_id: 1, options: { ...options, selector: "max" } },
      });

      expect(createAlertSpy.mock.calls[0][0].options).toEqual({ selector: "first", ...options });
      expect(createAlertSpy.mock.calls[1][0].options).toEqual({ ...options, selector: "max" });
    } finally {
      await connection.close();
    }
  });

  describe("widget tools", () => {
    const storedOptions = {
      position: { col: 0, row: 0, sizeX: 6, sizeY: 20 },
      parameterMappings: {
        window: { name: "window", type: "dashboard-level", mapTo: "window", title: "Window" },
      },
    };

    beforeEach(() => {
      jest.spyOn(redashClient, "getDashboard").mockResolvedValue({
        id: 53,
        widgets: [{ id: 317, dashboard_id: 53, width: 1, text: "", options: storedOptions }],
      } as never);
    });

    it("keeps parameter mappings when moving a widget", async () => {
      const updateSpy = jest.spyOn(redashClient, "updateWidget").mockResolvedValue({ id: 317 } as never);
      const connection = await connectDirectClient();

      try {
        const result = await connection.client.callTool({
          name: "update_widget_layout",
          arguments: { widgetId: 317, dashboardId: 53, position: { row: 2 } },
        });

        expect(result.isError).not.toBe(true);
        expect(updateSpy).toHaveBeenCalledWith(317, {
          text: "",
          options: {
            ...storedOptions,
            position: { ...storedOptions.position, row: 2 },
          },
        });
      } finally {
        await connection.close();
      }
    });

    it("keeps the position when updating parameter mappings", async () => {
      const updateSpy = jest.spyOn(redashClient, "updateWidget").mockResolvedValue({ id: 317 } as never);
      const connection = await connectDirectClient();

      try {
        const result = await connection.client.callTool({
          name: "update_widget_parameter_mappings",
          arguments: {
            widgetId: 317,
            dashboardId: 53,
            parameterMappings: [{ name: "variant", type: "static-value", value: "subs_b" }],
          },
        });

        expect(result.isError).not.toBe(true);
        const [, sent] = updateSpy.mock.calls[0];
        expect(sent.options.position).toEqual(storedOptions.position);
        expect(Object.keys(sent.options.parameterMappings).sort()).toEqual(["variant", "window"]);
      } finally {
        await connection.close();
      }
    });

    it("sends text and stored options when update_widget only changes text", async () => {
      const updateSpy = jest.spyOn(redashClient, "updateWidget").mockResolvedValue({ id: 317 } as never);
      const connection = await connectDirectClient();

      try {
        await connection.client.callTool({
          name: "update_widget",
          arguments: { widgetId: 317, dashboardId: 53, text: "## subs_b" },
        });

        expect(updateSpy).toHaveBeenCalledWith(317, { text: "## subs_b", options: storedOptions });
      } finally {
        await connection.close();
      }
    });

    it("preserves complete updates without a dashboard ID, including empty text", async () => {
      const readSpy = jest.spyOn(redashClient, "getWidget");
      const updateSpy = jest.spyOn(redashClient, "updateWidget").mockResolvedValue({ id: 317 } as never);
      const connection = await connectDirectClient();
      try {
        const result = await connection.client.callTool({
          name: "update_widget",
          arguments: { widgetId: 317, text: "", options: {} },
        });
        expect(result.isError).not.toBe(true);
        expect(readSpy).not.toHaveBeenCalled();
        expect(updateSpy).toHaveBeenCalledWith(317, { text: "", options: {} });
      } finally {
        await connection.close();
      }
    });

    it.each([
      { text: "new text" },
      { options: {} },
      { position: { row: 2 } },
      {},
    ])("rejects partial updates without a dashboard ID before writing: %j", async (patch) => {
      const readSpy = jest.spyOn(redashClient, "getWidget");
      const updateSpy = jest.spyOn(redashClient, "updateWidget");
      const connection = await connectDirectClient();
      try {
        const result = await connection.client.callTool({
          name: "update_widget", arguments: { widgetId: 317, ...patch },
        });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain("Add dashboardId");
        expect(readSpy).not.toHaveBeenCalled();
        expect(updateSpy).not.toHaveBeenCalled();
      } finally {
        await connection.close();
      }
    });

    it("applies a position patch to explicitly supplied replacement options without reading", async () => {
      const readSpy = jest.spyOn(redashClient, "getWidget");
      const updateSpy = jest.spyOn(redashClient, "updateWidget").mockResolvedValue({ id: 317 } as never);
      const connection = await connectDirectClient();
      try {
        const result = await connection.client.callTool({
          name: "update_widget",
          arguments: { widgetId: 317, text: "Title", options: storedOptions, position: { row: 2 } },
        });
        expect(result.isError).not.toBe(true);
        expect(readSpy).not.toHaveBeenCalled();
        expect(updateSpy).toHaveBeenCalledWith(317, {
          text: "Title",
          options: { ...storedOptions, position: { ...storedOptions.position, row: 2 } },
        });
      } finally {
        await connection.close();
      }
    });

    it("sends a null visualization_id for text widgets", async () => {
      const createSpy = jest.spyOn(redashClient, "createWidget").mockResolvedValue({ id: 400 } as never);
      const connection = await connectDirectClient();

      try {
        await connection.client.callTool({
          name: "create_widget",
          arguments: { dashboard_id: 53, width: 1, text: "## subs_b" },
        });

        expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({ visualization_id: null, text: "## subs_b" }));
      } finally {
        await connection.close();
      }
    });
  });

  it("passes pagination and search arguments through get_schema", async () => {
    const schemaPage = {
      page: 2,
      pageSize: 10,
      hasMore: false,
      nextPage: null,
      schema: [{ name: "users", columns: [{ name: "id", type: "integer" }] }],
    };
    const getSchemaPageSpy = jest
      .spyOn(redashClient, "getSchemaPage")
      .mockResolvedValue(schemaPage as never);
    const connection = await connectDirectClient();

    try {
      const result = await connection.client.callTool({
        name: "get_schema",
        arguments: { dataSourceId: "3", page: "2", pageSize: "10", search: "user" },
      });

      expect(result.isError).not.toBe(true);
      expect(getSchemaPageSpy).toHaveBeenCalledWith(3, 2, 10, "user");
      const [content] = result.content as Array<{ type: string; text: string }>;
      expect(JSON.parse(content.text)).toEqual(schemaPage);
    } finally {
      await connection.close();
    }
  });

  it("returns a pending Redash schema job unchanged", async () => {
    const schemaJob = {
      job: {
        id: "schema-job-123",
        updated_at: 0,
        status: 1,
        error: "",
        result: null,
        query_result_id: null,
      },
    };
    jest.spyOn(redashClient, "getSchemaPage").mockResolvedValue(schemaJob);
    const connection = await connectDirectClient();

    try {
      const result = await connection.client.callTool({
        name: "get_schema",
        arguments: { dataSourceId: 3 },
      });

      expect(result.isError).not.toBe(true);
      const [content] = result.content as Array<{ type: string; text: string }>;
      expect(JSON.parse(content.text)).toEqual(schemaJob);
    } finally {
      await connection.close();
    }
  });

  it("returns actionable guidance when a data source has no static schema", async () => {
    jest.spyOn(redashClient, "getSchemaPage").mockRejectedValue(new Error(
      "Data source 13 is a Query Results data source and does not expose a static schema; "
      + "use execute_adhoc_query with query_<query_id> or cached_query_<query_id> instead",
    ));
    const connection = await connectDirectClient();

    try {
      const result = await connection.client.callTool({
        name: "get_schema",
        arguments: { dataSourceId: 13 },
      });

      expect(result.isError).toBe(true);
      const [content] = result.content as Array<{ type: string; text: string }>;
      expect(content.text).toContain("Query Results data source");
      expect(content.text).toContain("execute_adhoc_query");
      expect(content.text).toContain("query_<query_id>");
    } finally {
      await connection.close();
    }
  });

  it("lists query and dashboard resources and reads both URI types", async () => {
    jest.spyOn(redashClient, "getQueries").mockResolvedValue({
      results: [{ id: 11, name: "Revenue", description: "Monthly revenue" }],
    } as never);
    jest.spyOn(redashClient, "getDashboards").mockResolvedValue({
      results: [{ id: 22, name: "Executive" }],
    } as never);
    jest.spyOn(redashClient, "getQuery").mockResolvedValue({ id: 11, name: "Revenue" } as never);
    jest.spyOn(redashClient, "executeQuery").mockResolvedValue({ rows: [{ revenue: 100 }] } as never);
    jest.spyOn(redashClient, "getDashboard").mockResolvedValue({ id: 22, name: "Executive" } as never);
    const connection = await connectDirectClient();

    try {
      const listed = await connection.client.listResources();
      expect(listed.resources).toEqual([
        {
          uri: "redash://query/11",
          name: "Revenue",
          description: "Monthly revenue",
        },
        {
          uri: "redash://dashboard/22",
          name: "Executive",
          description: "Dashboard ID: 22",
        },
      ]);

      const query = await connection.client.readResource({ uri: "redash://query/11" });
      expect(JSON.parse(resourceText(query.contents[0]))).toEqual({
        query: { id: 11, name: "Revenue" },
        result: { rows: [{ revenue: 100 }] },
      });

      const dashboard = await connection.client.readResource({ uri: "redash://dashboard/22" });
      expect(JSON.parse(resourceText(dashboard.contents[0]))).toEqual({ id: 22, name: "Executive" });
    } finally {
      await connection.close();
    }
  });

  it("reports resource listing failures to the MCP client", async () => {
    jest.spyOn(redashClient, "getQueries").mockRejectedValue(new Error("Redash unavailable"));
    jest.spyOn(redashClient, "getDashboards").mockResolvedValue({ results: [] } as never);
    const connection = await connectDirectClient();

    try {
      await expect(connection.client.listResources()).rejects.toThrow("Redash unavailable");
    } finally {
      await connection.close();
    }
  });

  it.each(CLIENT_VERSION_MATRIX)("serves %s clients over the stdio entrypoint", async (_label, clientOptions) => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const handle = await startStdioServer({ transport: serverTransport });
    const client = new Client(
      { name: "stdio-test-client", version: "1.0.0" },
      clientOptions,
    );

    try {
      await client.connect(clientTransport);
      const result = await client.listTools();
      expect(result.tools).toHaveLength(toolDefinitions.length);
    } finally {
      await client.close();
      await handle.close();
    }
  });
});

async function connectDirectClient(): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createRedashMcpServer();
  const client = new Client({ name: "redash-mcp-test-client", version: "1.0.0" });

  await server.connect(serverTransport as Transport);
  await client.connect(clientTransport);

  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function resourceText(content: { text: string } | { blob: string } | undefined): string {
  if (!content || !("text" in content)) {
    throw new Error("Expected a text resource");
  }

  return content.text;
}
