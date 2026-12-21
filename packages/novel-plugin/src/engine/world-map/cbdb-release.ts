/** 官方 cbdb-sqlite 2026-12-19 快照。升级时同步复核版本、包体和解压后的数据库。 */
const path = "/datasets/cbdb/cbdb-sqlite/resolve/20cf5f0f3f72509356c3b2df2c460d0e14209c27/latest.zip";
export const CBDB_OFFICIAL_URL = `https://huggingface.co${path}`;
export const CBDB_MIRROR_URL = `https://hf-mirror.com${path}`;
export const CBDB_BYTES = 134170695;
export const CBDB_RELEASE = {
  version: "cbdb_20261219",
  zipCrc: 0xed715483,
  zipSha256: "c91f06c37cd0ad9b5dd10b5add71fd70cb1fa1e271dabc0fb0e196317751ebe4",
  sqliteBytes: 571240448,
  sqliteSha256: "dc61158c4a11d431795b0d8d53a9bf34504eab495716bcdeacebe60a4fbf2378",
};
