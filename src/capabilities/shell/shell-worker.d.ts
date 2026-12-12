// shell-worker.txt as text (scripts/build-shell.mjs writes it)
declare module "*.txt" {
  const content: string;
  export default content;
}
