// @ts-check

/** @type {import('@docusaurus/plugin-content-docs').SidebarsConfig} */
const sidebars = {
  docsSidebar: [
    "intro",
    "supported-diagrams",
    "deployment/docker",
    "deployment/nginx",
    "deployment/environment-variables",
    "deployment/migration-1x-to-2x",
    {
      type: "category",
      label: "Access control",
      items: ["access/modes", "access/permissions"],
    },
    {
      type: "category",
      label: "Project",
      items: [
        "project/license",
        "project/contributing",
        "project/commercial-use",
        "project/collection-notice",
        "project/third-party-notices",
      ],
    },
  ],
};

export default sidebars;
