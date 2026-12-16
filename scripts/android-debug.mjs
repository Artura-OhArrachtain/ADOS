import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const projectRoot = resolve(import.meta.dirname, "..");
const androidRoot = join(projectRoot, "android");
const javaExecutableName = process.platform === "win32" ? "java.exe" : "java";
const npmExecutable = process.platform === "win32" ? "npm.cmd" : "npm";
const gradleExecutable = process.platform === "win32" ? "gradlew.bat" : "./gradlew";

function javaMajor(javaHome) {
  if (!javaHome) return 0;
  const java = join(javaHome, "bin", javaExecutableName);
  const release = join(javaHome, "release");
  if (!existsSync(java)) return 0;
  try {
    const version = readFileSync(release, "utf8").match(/^JAVA_VERSION="([^"]+)"/m)?.[1];
    return version ? Number(version.split(".")[0]) : 0;
  } catch {
    return 0;
  }
}

function children(path) {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(path, entry.name));
  } catch {
    return [];
  }
}

function findJavaHome() {
  const candidates = [
    process.env.JAVA_HOME,
    process.env.JDK_21,
    process.env.JDK21_HOME,
    process.env.ANDROID_STUDIO_JBR
  ];

  if (process.platform === "darwin") {
    const result = spawnSync("/usr/libexec/java_home", ["-v", "21"], { encoding: "utf8" });
    if (result.status === 0) candidates.push(result.stdout.trim());
    candidates.push("/Applications/Android Studio.app/Contents/jbr/Contents/Home");
  } else if (process.platform === "win32") {
    const roots = [
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
      process.env.LOCALAPPDATA
    ].filter(Boolean);
    for (const root of roots) {
      candidates.push(
        ...children(join(root, "Java")),
        ...children(join(root, "Eclipse Adoptium")),
        join(root, "Android", "Android Studio", "jbr")
      );
    }
  } else {
    candidates.push(
      ...children("/usr/lib/jvm"),
      ...children("/opt"),
      join(homedir(), "android-studio", "jbr"),
      "/opt/android-studio/jbr",
      "/usr/local/android-studio/jbr"
    );
  }

  return [...new Set(candidates.filter(Boolean))]
    .map((path) => resolve(path))
    .find((path) => javaMajor(path) >= 21);
}

function run(command, args, options) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || projectRoot,
    env: options.env,
    stdio: "inherit"
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}

const javaHome = findJavaHome();
if (!javaHome) {
  console.error([
    "ADOS requires JDK 21 for Capacitor 8 and its Android plugins.",
    "Install JDK 21 and set JAVA_HOME to that directory.",
    "In Android Studio, also select JDK 21 under Settings > Build, Execution, Deployment > Build Tools > Gradle > Gradle JDK."
  ].join("\n"));
  process.exit(1);
}

const environment = {
  ...process.env,
  JAVA_HOME: javaHome,
  PATH: `${join(javaHome, "bin")}${delimiter}${process.env.PATH || ""}`
};

console.log(`Using JDK ${javaMajor(javaHome)} from ${javaHome}`);
run(npmExecutable, ["run", "android:sync"], { env: environment });
run(resolve(androidRoot, gradleExecutable), ["assembleDebug"], {
  cwd: androidRoot,
  env: environment
});
