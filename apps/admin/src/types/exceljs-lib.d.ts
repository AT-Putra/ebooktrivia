// The two exceljs modules the question import uses, imported on their own (lib/settings/trivia-import.ts): the package's main
// entry also loads its streaming reader, and with it unzipper, which the console never uses and which does not bundle
// (its S3 source requires @aws-sdk/client-s3).
declare module "exceljs/lib/doc/workbook.js" {
  import { Workbook } from "exceljs";
  export default Workbook;
}
declare module "exceljs/lib/doc/enums.js" {
  import { ValueType } from "exceljs";
  const enums: { readonly ValueType: typeof ValueType };
  export default enums;
}
