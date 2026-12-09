import fs from "fs/promises";
import os from "os";
import path from "path";
import { createHash } from "crypto";
import { spawn } from "child_process";

import { loadConfig } from "../../main";
import { Config } from "../../config/index.js";
import { fetchBinary } from "../binaries/fetch.js";
import { generateResources } from "./resources";
import { fileURLToPath } from "url";
// @ts-ignore
import pkg from "../../package.json" assert { type: "json" };

const PROJECT_ROOT = process.cwd();

const DIST_DIR = path.join(PROJECT_ROOT, "dist");

const RELEASE_DIR = path.join(
    PROJECT_ROOT,
    "release",
    "linux"
);
const BUILD_DIR = path.join(PROJECT_ROOT, "build", "linux-src", "linux");
const APPDIR_BIN_DIR = path.join(
    RELEASE_DIR,
    "AppDir",
    "usr",
    "bin"
);

interface LinuxConfig {
    binaryName?: string;
    compiler?: string;
    buildProfile?: "Debug" | "Release";
    pkgConfigPackages?: string[];
    port?: number;
    maintainer?: string;
}

function logStep(message: string) {
    console.log(`\n=== ${message} ===`);
}

function logSuccess(message: string) {
    console.log(`✓ ${message}`);
}

function logInfo(message: string) {
    console.log(`ℹ️ ${message}`);
}

/* --------------------------- Configuration --------------------------- */

function linuxPackageIdentifier(value: string): string {
    const slug = value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "app";

    return slug.startsWith("vaderjs-")
        ? slug
        : `vaderjs-${slug}`;
}

async function getLinuxConfig(): Promise<LinuxConfig> {
    const config: Config = await loadConfig();
    const linuxConfig = (config.platforms?.linux || {}) as LinuxConfig;

    return {
        binaryName: config.app?.name || "app",
        compiler: "g++",
        buildProfile: config.platforms?.linux?.buildProfile || "Release",
        ...linuxConfig,
        port: config.server?.port || 3000,
        pkgConfigPackages: [
            ...new Set([
                "gtk+-3.0",
                "webkit2gtk-4.1",
                "libsoup-3.0",
                "json-glib-1.0",
                "openssl",
                ...(linuxConfig.pkgConfigPackages || [])
            ])
        ]
    };
}

/* --------------------------- Process Utilities --------------------------- */

function runCommand(
    command: string,
    args: string[],
    cwd = PROJECT_ROOT
): Promise<void> {

    return new Promise((resolve, reject) => {

        const child = spawn(command, args, {
            cwd,
            stdio: "inherit"
        });

        child.on("error", reject);

        child.on("close", code => {

            if (code === 0) {
                resolve();
            } else {
                reject(
                    new Error(
                        `${command} exited with code ${code}`
                    )
                );
            }

        });

    });
}

function captureCommand(
    command: string,
    args: string[],
    cwd = PROJECT_ROOT
): Promise<string> {

    return new Promise((resolve, reject) => {

        const child = spawn(command, args, { cwd });

        let stdout = "";
        let stderr = "";

        child.stdout.on("data", data => {
            stdout += data;
        });

        child.stderr.on("data", data => {
            stderr += data;
        });

        child.on("error", reject);

        child.on("close", code => {

            if (code === 0) {
                resolve(stdout.trim());
            } else {
                reject(
                    new Error(
                        stderr || `${command} failed`
                    )
                );
            }

        });

    });
}

/* --------------------------- Template Initialization --------------------------- */

async function copyTemplateTree(sourceDir: string, targetDir: string): Promise<void> {
    await fs.mkdir(targetDir, { recursive: true });

    const entries = await fs.readdir(sourceDir, { withFileTypes: true });
    await Promise.all(entries.map(async entry => {
        if (
            entry.name === ".ready" ||
            entry.name === "webview"
        ) {
            return;
        }

        const source = path.join(sourceDir, entry.name);
        const target = path.join(targetDir, entry.name);

        if (entry.isDirectory()) {
            await copyTemplateTree(source, target);
        } else if (entry.isFile()) {
            await fs.copyFile(source, target);
        } else if (entry.isSymbolicLink()) {
            await fs.symlink(await fs.readlink(source), target);
        } else {
            throw new Error(`Unsupported entry in Linux template: ${source}`);
        }
    }));
}

async function hasLinuxTemplateSource(projectDir: string): Promise<boolean> {
    const candidates = [
        projectDir,
        path.join(projectDir, "linux"),
        path.join(projectDir, "src", "linux")
    ];

    for (const candidate of candidates) {
        try {
            await fs.access(path.join(candidate, "view.cpp"));
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                throw error;
            }
        }
    }

    return false;
}

async function initLinuxTemplate(projectDir: string) {
    const versionFile = path.join(projectDir, ".vaderjs-binary-version");
    let installedVersion = "";

    try {
        installedVersion = (await fs.readFile(versionFile, "utf8")).trim();
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
    }

    const hasExistingSource = await hasLinuxTemplateSource(projectDir);
    if (installedVersion === pkg.binaryVersion && hasExistingSource) {
        logInfo(`Using existing Linux template (${pkg.binaryVersion}).`);
        return;
    }

    if (!installedVersion && hasExistingSource) {
        // Preserve build directories created before the version marker existed.
        await fs.writeFile(versionFile, `${pkg.binaryVersion}\n`, "utf8");
        logInfo(
            `Keeping existing Linux template and recording version ${pkg.binaryVersion}.`
        );
        return;
    }

    const binaryDir = await fetchBinary(
        "linux",
        pkg.binaryVersion
    );
    logInfo(`Refreshing Linux template from ${binaryDir}`);
    await fs.mkdir(projectDir, { recursive: true });

    // Avoid preserving Linux modes when the project is on a WSL Windows mount.
    await copyTemplateTree(binaryDir, projectDir);
    await fs.writeFile(versionFile, `${pkg.binaryVersion}\n`, "utf8");

    logSuccess(`Linux native template initialized (${pkg.binaryVersion}).`);
}

/* --------------------------- Native Source Patching --------------------------- */

async function patchNativeSource(projectDir: string) {

    const config: Config = await loadConfig();

    const sourceCpp = path.join(
        projectDir,
        "view.cpp"
    );

    const originalSource = await fs.readFile(
        sourceCpp,
        "utf8"
    );
    let source = originalSource;

    const title = config.app?.name || "app";

    const escapeCppString = (value: string) =>
        value
            .replace(/\\/g, "\\\\")
            .replace(/"/g, '\\"')
            .replace(/\n/g, "\\n")
            .replace(/\r/g, "\\r");

    const escapedTitle = escapeCppString(title);
    const escapedAppId = escapeCppString(linuxPackageIdentifier(title));

    source = source.replace(
        /#include\s*(?:"webview\.h"|<webview\.h>)/,
        "#include <webview/webview.h>"
    );

    if (!source.includes("#include <webview/webview.h>")) {
        throw new Error(
            "Linux native template is missing its WebView header include."
        );
    }

    const nativeIncludes = [
        "#include <libsoup/soup.h>",
        "#include <gio/gio.h>",
        "#include <json-glib/json-glib.h>",
        "#include <openssl/crypto.h>",
        "#include <openssl/evp.h>",
        "#include <openssl/rand.h>",
        "#include <glib/gstdio.h>",
        "#include \"resources.h\"",
        "#include <array>",
        "#include <cerrno>",
        "#include <cmath>",
        "#include <cstdlib>",
        "#include <cstring>",
        "#include <fcntl.h>",
        "#include <fstream>",
        "#include <iostream>",
        "#include <iterator>",
        "#include <limits>",
        "#include <memory>",
        "#include <stdexcept>",
        "#include <sys/stat.h>",
        "#include <unistd.h>",
        "#include <vector>"
    ];
    const missingNativeIncludes = nativeIncludes.filter(
        include => !source.includes(include)
    );
    if (missingNativeIncludes.length > 0) {
        source = source.replace(
            "#include <webview/webview.h>",
            `#include <webview/webview.h>\n${missingNativeIncludes.join("\n")}`
        );
    }
    source = source.replace("#include <libsecret/secret.h>", "");

    const appIdDefinition = `#define VADER_APP_ID "${escapedAppId}"`;
    const appIdDefinitions = source.match(/^#define VADER_APP_ID .*$/gm) || [];
    if (appIdDefinitions.length > 0) {
        let keptDefinition = false;
        source = source.replace(/^#define VADER_APP_ID .*$/gm, () => {
            if (keptDefinition) {
                return "";
            }
            keptDefinition = true;
            return appIdDefinition;
        });
    } else {
        source = source.replace(
            "#include <webview/webview.h>",
            `#include <webview/webview.h>\n${appIdDefinition}`
        );
    }

    const embeddedServerSource = `
#if !VADER_DEV
static void serveEmbeddedResource(
    SoupServer*,
    SoupServerMessage* message,
    const char* path,
    GHashTable*,
    gpointer
) {
    std::string resourcePath = path ? path : "/";

    if (resourcePath.empty() || resourcePath == "/") {
        resourcePath = "index.html";
    } else if (resourcePath.front() == '/') {
        resourcePath.erase(0, 1);
    }

    if (!resourcePath.empty() && resourcePath.back() == '/') {
        resourcePath += "index.html";
    }

    const EmbeddedResource* resource = findResource(resourcePath);
    if (!resource && resourcePath.find('.') == std::string::npos) {
        resource = findResource("index.html");
    }

    if (!resource) {
        static const char notFound[] = "Not Found";
        soup_server_message_set_status(message, SOUP_STATUS_NOT_FOUND, nullptr);
        soup_server_message_set_response(
            message,
            "text/plain",
            SOUP_MEMORY_STATIC,
            notFound,
            sizeof(notFound) - 1
        );
        return;
    }

    soup_server_message_set_status(message, SOUP_STATUS_OK, nullptr);
    soup_server_message_set_response(
        message,
        resource->mimeType,
        SOUP_MEMORY_COPY,
        reinterpret_cast<const char*>(resource->data),
        resource->size
    );
}

static SoupServer* startEmbeddedResourceServer() {
    SoupServer* server = soup_server_new(nullptr, nullptr);
    soup_server_add_handler(
        server,
        nullptr,
        serveEmbeddedResource,
        nullptr,
        nullptr
    );

    GError* error = nullptr;
    if (!soup_server_listen_local(
            server,
            0,
            SOUP_SERVER_LISTEN_IPV4_ONLY,
            &error
        )) {
        std::cerr << "Failed to start embedded frontend server: "
                  << (error ? error->message : "unknown error")
                  << std::endl;
        if (error) {
            g_error_free(error);
        }
        g_object_unref(server);
        return nullptr;
    }

    return server;
}
#endif
`;

    const linuxExternalCommandSource = `
static bool launchExternalCommand(
    const char* command,
    const std::string& target
) {
    gchar* arguments[] = {
        const_cast<gchar*>(command),
        const_cast<gchar*>(target.c_str()),
        nullptr
    };
    GError* error = nullptr;
    const gboolean launched = g_spawn_async(
        nullptr,
        arguments,
        nullptr,
        G_SPAWN_SEARCH_PATH,
        nullptr,
        nullptr,
        nullptr,
        &error
    );
    if (error) {
        g_error_free(error);
    }
    return launched;
}
`.trim();

    const linuxOpenExternalSource = `
static std::string linuxOpenExternal(std::string target, bool reveal) {
    if (target.empty()) {
        throw std::runtime_error("Target cannot be empty.");
    }

    if (reveal) {
        std::error_code error;
        if (!fs::exists(target, error) || error) {
            throw std::runtime_error(
                error ? error.message() : "Path does not exist: " + target
            );
        }
        if (!fs::is_directory(target, error)) {
            target = fs::path(target).parent_path().string();
        }
        if (error) {
            throw std::runtime_error(error.message());
        }
        if (target.empty()) {
            target = fs::current_path().string();
        }
        GError* uriError = nullptr;
        gchar* uri = g_filename_to_uri(target.c_str(), nullptr, &uriError);
        if (!uri) {
            const std::string message =
                uriError ? uriError->message : "Unable to convert path to URI.";
            if (uriError) {
                g_error_free(uriError);
            }
            throw std::runtime_error(message);
        }
        target = uri;
        g_free(uri);
    }

    GError* error = nullptr;
    const gboolean launched = g_app_info_launch_default_for_uri(
        target.c_str(),
        nullptr,
        &error
    );
    if (launched) {
        return "true";
    }

    const std::string launchError =
        error ? error->message : "Unable to open target.";
    if (error) {
        g_error_free(error);
    }

    const bool isWsl =
        g_getenv("WSL_INTEROP") || g_getenv("WSL_DISTRO_NAME");
    if (isWsl &&
        (launchExternalCommand("wslview", target) ||
         (!reveal && launchExternalCommand("explorer.exe", target)))) {
        return "true";
    }
    if (launchExternalCommand("xdg-open", target)) {
        return "true";
    }

    throw std::runtime_error(
        launchError +
        " Install a desktop URI handler such as xdg-open, or wslview on WSL."
    );
}
`.trim();

    const linuxSecureStoreCryptoSource = `
struct LinuxSecureStoreKey {
    std::array<unsigned char, 32> bytes{};
    ~LinuxSecureStoreKey() {
        OPENSSL_cleanse(bytes.data(), bytes.size());
    }
};

static int linuxHexValue(char value) {
    if (value >= '0' && value <= '9') return value - '0';
    if (value >= 'a' && value <= 'f') return value - 'a' + 10;
    if (value >= 'A' && value <= 'F') return value - 'A' + 10;
    return -1;
}

static LinuxSecureStoreKey linuxSecureStoreKey() {
    const char* encoded = std::getenv("VADERJS_SECURE_STORE_KEY");
    if (!encoded || std::strlen(encoded) != 64) {
        throw std::runtime_error(
            "Set VADERJS_SECURE_STORE_KEY to a persistent 64-character hexadecimal key."
        );
    }

    LinuxSecureStoreKey key;
    for (std::size_t index = 0; index < key.bytes.size(); ++index) {
        const int high = linuxHexValue(encoded[index * 2]);
        const int low = linuxHexValue(encoded[index * 2 + 1]);
        if (high < 0 || low < 0) {
            throw std::runtime_error(
                "VADERJS_SECURE_STORE_KEY must contain only hexadecimal characters."
            );
        }
        key.bytes[index] = static_cast<unsigned char>((high << 4) | low);
    }
    return key;
}

static fs::path linuxSecureStorePath() {
    return fs::path(g_get_user_data_dir()) / VADER_APP_ID / "secure-store.bin";
}

static std::string readLinuxSecureStoreFile(const fs::path& path) {
    const int descriptor = open(
        path.c_str(),
        O_RDONLY | O_CLOEXEC | O_NOFOLLOW
    );
    if (descriptor < 0) {
        if (errno == ENOENT) {
            return "";
        }
        throw std::runtime_error(
            "Unable to open secure store: " + std::string(std::strerror(errno))
        );
    }

    struct stat status {};
    if (fstat(descriptor, &status) != 0 ||
        !S_ISREG(status.st_mode) ||
        status.st_uid != getuid() ||
        status.st_size == 0 ||
        status.st_size < 0 ||
        status.st_size > 16 * 1024 * 1024) {
        close(descriptor);
        throw std::runtime_error("Secure store file is invalid or too large.");
    }
    if (fchmod(descriptor, 0600) != 0) {
        close(descriptor);
        throw std::runtime_error("Unable to restrict secure store file permissions.");
    }

    std::string content(static_cast<std::size_t>(status.st_size), '\\0');
    std::size_t offset = 0;
    while (offset < content.size()) {
        const ssize_t count = read(
            descriptor,
            &content[offset],
            content.size() - offset
        );
        if (count < 0 && errno == EINTR) {
            continue;
        }
        if (count <= 0) {
            close(descriptor);
            throw std::runtime_error("Unable to read secure store file.");
        }
        offset += static_cast<std::size_t>(count);
    }
    close(descriptor);
    return content;
}

static std::string decryptLinuxSecureStore(
    const std::string& encrypted,
    const LinuxSecureStoreKey& key
) {
    constexpr std::size_t headerSize = 8;
    constexpr std::size_t nonceSize = 12;
    constexpr std::size_t tagSize = 16;
    if (encrypted.size() < headerSize + nonceSize + tagSize ||
        encrypted.compare(0, headerSize, "VJSSEC01") != 0) {
        throw std::runtime_error("Secure store file has an invalid format.");
    }

    const std::size_t cipherSize =
        encrypted.size() - headerSize - nonceSize - tagSize;
    if (cipherSize > static_cast<std::size_t>(std::numeric_limits<int>::max())) {
        throw std::runtime_error("Secure store file is too large.");
    }

    std::unique_ptr<EVP_CIPHER_CTX, decltype(&EVP_CIPHER_CTX_free)> context(
        EVP_CIPHER_CTX_new(),
        EVP_CIPHER_CTX_free
    );
    if (!context ||
        EVP_DecryptInit_ex(context.get(), EVP_aes_256_gcm(), nullptr, nullptr, nullptr) != 1 ||
        EVP_CIPHER_CTX_ctrl(
            context.get(),
            EVP_CTRL_GCM_SET_IVLEN,
            nonceSize,
            nullptr
        ) != 1 ||
        EVP_DecryptInit_ex(
            context.get(),
            nullptr,
            nullptr,
            key.bytes.data(),
            reinterpret_cast<const unsigned char*>(encrypted.data() + headerSize)
        ) != 1) {
        throw std::runtime_error("Unable to initialize secure store decryption.");
    }

    int associatedDataSize = 0;
    if (EVP_DecryptUpdate(
            context.get(),
            nullptr,
            &associatedDataSize,
            reinterpret_cast<const unsigned char*>("VJSSEC01"),
            headerSize
        ) != 1 ||
        EVP_DecryptUpdate(
            context.get(),
            nullptr,
            &associatedDataSize,
            reinterpret_cast<const unsigned char*>(VADER_APP_ID),
            std::strlen(VADER_APP_ID)
        ) != 1) {
        throw std::runtime_error("Unable to authenticate secure store metadata.");
    }

    std::string plaintext(cipherSize + 16, '\\0');
    int plaintextSize = 0;
    int finalSize = 0;
    if (EVP_DecryptUpdate(
            context.get(),
            reinterpret_cast<unsigned char*>(&plaintext[0]),
            &plaintextSize,
            reinterpret_cast<const unsigned char*>(
                encrypted.data() + headerSize + nonceSize
            ),
            static_cast<int>(cipherSize)
        ) != 1 ||
        EVP_CIPHER_CTX_ctrl(
            context.get(),
            EVP_CTRL_GCM_SET_TAG,
            tagSize,
            const_cast<char*>(encrypted.data() + encrypted.size() - tagSize)
        ) != 1 ||
        EVP_DecryptFinal_ex(
            context.get(),
            reinterpret_cast<unsigned char*>(&plaintext[0]) + plaintextSize,
            &finalSize
        ) != 1) {
        throw std::runtime_error(
            "Secure store authentication failed; check the key or file integrity."
        );
    }
    plaintext.resize(static_cast<std::size_t>(plaintextSize + finalSize));
    return plaintext;
}

static std::string loadLinuxSecureStore() {
    const std::string encrypted = readLinuxSecureStoreFile(linuxSecureStorePath());
    if (encrypted.empty()) {
        return "{}";
    }
    const LinuxSecureStoreKey key = linuxSecureStoreKey();
    return decryptLinuxSecureStore(encrypted, key);
}

static std::string encryptLinuxSecureStore(
    const std::string& plaintext,
    const LinuxSecureStoreKey& key
) {
    constexpr std::size_t nonceSize = 12;
    constexpr std::size_t tagSize = 16;
    constexpr std::size_t maxFileSize = 16 * 1024 * 1024;
    constexpr std::size_t fileOverhead = 8 + nonceSize + tagSize;
    if (plaintext.size() > maxFileSize - fileOverhead) {
        throw std::runtime_error("Secure store data is too large.");
    }
    if (plaintext.size() > static_cast<std::size_t>(std::numeric_limits<int>::max())) {
        throw std::runtime_error("Secure store data is too large.");
    }

    std::array<unsigned char, nonceSize> nonce{};
    std::array<unsigned char, tagSize> tag{};
    if (RAND_bytes(nonce.data(), nonce.size()) != 1) {
        throw std::runtime_error("Unable to generate secure store nonce.");
    }

    std::unique_ptr<EVP_CIPHER_CTX, decltype(&EVP_CIPHER_CTX_free)> context(
        EVP_CIPHER_CTX_new(),
        EVP_CIPHER_CTX_free
    );
    if (!context ||
        EVP_EncryptInit_ex(context.get(), EVP_aes_256_gcm(), nullptr, nullptr, nullptr) != 1 ||
        EVP_CIPHER_CTX_ctrl(
            context.get(),
            EVP_CTRL_GCM_SET_IVLEN,
            nonceSize,
            nullptr
        ) != 1 ||
        EVP_EncryptInit_ex(
            context.get(),
            nullptr,
            nullptr,
            key.bytes.data(),
            nonce.data()
        ) != 1) {
        throw std::runtime_error("Unable to initialize secure store encryption.");
    }

    int associatedDataSize = 0;
    if (EVP_EncryptUpdate(
            context.get(),
            nullptr,
            &associatedDataSize,
            reinterpret_cast<const unsigned char*>("VJSSEC01"),
            8
        ) != 1 ||
        EVP_EncryptUpdate(
            context.get(),
            nullptr,
            &associatedDataSize,
            reinterpret_cast<const unsigned char*>(VADER_APP_ID),
            std::strlen(VADER_APP_ID)
        ) != 1) {
        throw std::runtime_error("Unable to authenticate secure store metadata.");
    }

    std::string ciphertext(plaintext.size() + 16, '\\0');
    int ciphertextSize = 0;
    int finalSize = 0;
    if (EVP_EncryptUpdate(
            context.get(),
            reinterpret_cast<unsigned char*>(&ciphertext[0]),
            &ciphertextSize,
            reinterpret_cast<const unsigned char*>(plaintext.data()),
            static_cast<int>(plaintext.size())
        ) != 1 ||
        EVP_EncryptFinal_ex(
            context.get(),
            reinterpret_cast<unsigned char*>(&ciphertext[0]) + ciphertextSize,
            &finalSize
        ) != 1 ||
        EVP_CIPHER_CTX_ctrl(
            context.get(),
            EVP_CTRL_GCM_GET_TAG,
            tagSize,
            tag.data()
        ) != 1) {
        throw std::runtime_error("Unable to encrypt secure store data.");
    }
    ciphertext.resize(static_cast<std::size_t>(ciphertextSize + finalSize));

    std::string output("VJSSEC01", 8);
    output.append(reinterpret_cast<const char*>(nonce.data()), nonce.size());
    output += ciphertext;
    output.append(reinterpret_cast<const char*>(tag.data()), tag.size());
    return output;
}

static void saveLinuxSecureStore(const std::string& json) {
    const LinuxSecureStoreKey key = linuxSecureStoreKey();
    const std::string encrypted = encryptLinuxSecureStore(json, key);
    const fs::path path = linuxSecureStorePath();
    const fs::path directory = path.parent_path();
    if (g_mkdir_with_parents(directory.c_str(), 0700) != 0 ||
        g_chmod(directory.c_str(), 0700) != 0) {
        throw std::runtime_error(
            "Unable to create secure store directory: " +
            std::string(std::strerror(errno))
        );
    }

    std::string temporaryPath = path.string() + ".tmpXXXXXX";
    std::vector<char> temporaryName(
        temporaryPath.begin(),
        temporaryPath.end()
    );
    temporaryName.push_back('\\0');
    const int descriptor = g_mkstemp_full(
        temporaryName.data(),
        O_WRONLY | O_CLOEXEC,
        0600
    );
    if (descriptor < 0) {
        throw std::runtime_error(
            "Unable to create secure store file: " +
            std::string(std::strerror(errno))
        );
    }

    bool open = true;
    try {
        std::size_t offset = 0;
        while (offset < encrypted.size()) {
            const ssize_t count = write(
                descriptor,
                encrypted.data() + offset,
                encrypted.size() - offset
            );
            if (count < 0 && errno == EINTR) {
                continue;
            }
            if (count <= 0) {
                throw std::runtime_error("Unable to write secure store file.");
            }
            offset += static_cast<std::size_t>(count);
        }
        const int flushResult = fsync(descriptor);
        const int closeResult = close(descriptor);
        open = false;
        if (flushResult != 0 || closeResult != 0) {
            throw std::runtime_error("Unable to flush secure store file.");
        }
        if (g_rename(temporaryName.data(), path.c_str()) != 0) {
            throw std::runtime_error(
                "Unable to publish secure store file: " +
                std::string(std::strerror(errno))
            );
        }
    } catch (...) {
        if (open) {
            close(descriptor);
        }
        g_unlink(temporaryName.data());
        throw;
    }
}
`.trim();

    const linuxSecureStoreAvailabilitySource = `
static bool linuxSecureStoreAvailable() {
    const char* encoded = std::getenv("VADERJS_SECURE_STORE_KEY");
    if (!encoded || std::strlen(encoded) != 64) {
        return false;
    }
    for (std::size_t index = 0; index < 64; ++index) {
        if (linuxHexValue(encoded[index]) < 0) {
            return false;
        }
    }
    return true;
}
`.trim();

    const nativeBridgeSource = `
struct JsonParserDeleter {
    void operator()(JsonParser* parser) const {
        g_object_unref(parser);
    }
};

static JsonNode* loadJson(const std::string& text, JsonParser* parser) {
    GError* error = nullptr;
    if (!json_parser_load_from_data(parser, text.data(), text.size(), &error)) {
        const std::string message = error ? error->message : "Invalid JSON.";
        if (error) {
            g_error_free(error);
        }
        throw std::runtime_error(message);
    }
    return json_parser_get_root(parser);
}

static JsonObject* loadJsonObject(
    const std::string& text,
    JsonParser* parser
) {
    JsonNode* root = loadJson(text, parser);
    if (!root || !JSON_NODE_HOLDS_OBJECT(root)) {
        throw std::runtime_error("Expected a JSON object.");
    }
    return json_node_get_object(root);
}

static std::string jsonStringMember(
    JsonObject* object,
    const char* member
) {
    if (!object || !json_object_has_member(object, member)) {
        return "";
    }

    JsonNode* node = json_object_get_member(object, member);
    if (!JSON_NODE_HOLDS_VALUE(node) ||
        json_node_get_value_type(node) != G_TYPE_STRING) {
        return "";
    }
    return json_node_get_string(node);
}

static std::vector<std::string> parseStringArguments(
    const std::string& params
) {
    std::unique_ptr<JsonParser, JsonParserDeleter> parser(json_parser_new());
    JsonNode* root = loadJson(params, parser.get());
    if (!root || !JSON_NODE_HOLDS_ARRAY(root)) {
        throw std::runtime_error("Native function arguments must be an array.");
    }

    JsonArray* array = json_node_get_array(root);
    std::vector<std::string> values;
    const guint length = json_array_get_length(array);
    values.reserve(length);
    for (guint index = 0; index < length; ++index) {
        JsonNode* node = json_array_get_element(array, index);
        if (!JSON_NODE_HOLDS_VALUE(node) ||
            json_node_get_value_type(node) != G_TYPE_STRING) {
            throw std::runtime_error("Native function arguments must be strings.");
        }
        values.emplace_back(json_node_get_string(node));
    }
    return values;
}

static std::string requireArgument(
    const std::vector<std::string>& values,
    std::size_t index
) {
    if (index >= values.size()) {
        throw std::runtime_error("Missing native function argument.");
    }
    return values[index];
}

static std::string jsonString(const std::string& value) {
    JsonNode* node = json_node_new(JSON_NODE_VALUE);
    json_node_set_string(node, value.c_str());
    JsonGenerator* generator = json_generator_new();
    json_generator_set_root(generator, node);
    gsize length = 0;
    gchar* encoded = json_generator_to_data(generator, &length);
    std::string result(encoded, length);
    g_free(encoded);
    g_object_unref(generator);
    json_node_free(node);
    return result;
}

static std::string serializeJsonNode(JsonNode* node) {
    JsonGenerator* generator = json_generator_new();
    json_generator_set_root(generator, node);
    gsize length = 0;
    gchar* encoded = json_generator_to_data(generator, &length);
    std::string result(encoded, length);
    g_free(encoded);
    g_object_unref(generator);
    return result;
}

static std::string nativeError(const std::string& message) {
    return "{" + jsonString("error") + ":" + jsonString(message) + "}";
}

static std::string linuxReadFile(const std::string& path) {
    std::ifstream file(path, std::ios::binary);
    if (!file.is_open()) {
        return jsonString("");
    }

    std::stringstream content;
    content << file.rdbuf();
    if (file.bad()) {
        throw std::runtime_error("Unable to read file: " + path);
    }
    return jsonString(content.str());
}

static std::string linuxListDir(const std::string& path) {
    std::error_code error;
    fs::directory_iterator entry(path.empty() ? "." : path, error);
    if (error) {
        throw std::runtime_error(error.message());
    }

    std::string names = "[";
    bool first = true;
    const fs::directory_iterator end;
    for (; entry != end; entry.increment(error)) {
        if (error) {
            throw std::runtime_error(error.message());
        }
        if (!first) {
            names += ",";
        }
        names += jsonString(entry->path().filename().string());
        first = false;
    }
    return names + "]";
}

${linuxExternalCommandSource}

${linuxOpenExternalSource}

struct NativeHttpContext {
    webview::webview* view;
    std::string id;
    SoupSession* session;
    SoupMessage* message;
};

struct JsonHeaders {
    std::string value = "{";
    bool first = true;
};

static void appendJsonHeader(
    const char* name,
    const char* value,
    gpointer userData
) {
    auto* headers = static_cast<JsonHeaders*>(userData);
    if (!headers->first) {
        headers->value += ",";
    }
    headers->value += jsonString(name) + ":" + jsonString(value);
    headers->first = false;
}

static std::string linuxHttpResponse(
    SoupMessage* message,
    GBytes* body
) {
    gsize length = 0;
    const char* bytes = static_cast<const char*>(
        g_bytes_get_data(body, &length)
    );
    const std::string content = bytes
        ? std::string(bytes, length)
        : std::string();

    JsonHeaders headers;
    soup_message_headers_foreach(
        soup_message_get_response_headers(message),
        appendJsonHeader,
        &headers
    );
    headers.value += "}";

    const char* reason = soup_message_get_reason_phrase(message);
    return "{" + jsonString("status") + ":" +
        std::to_string(soup_message_get_status(message)) + "," +
        jsonString("statusText") + ":" + jsonString(reason ? reason : "") + "," +
        jsonString("headers") + ":" + headers.value + "," +
        jsonString("body") + ":" + jsonString(content) + "}";
}

static void finishLinuxHttpRequest(
    GObject* source,
    GAsyncResult* result,
    gpointer userData
) {
    std::unique_ptr<NativeHttpContext> context(
        static_cast<NativeHttpContext*>(userData)
    );
    GError* error = nullptr;
    GBytes* body = soup_session_send_and_read_finish(
        SOUP_SESSION(source),
        result,
        &error
    );

    const std::string response = error
        ? nativeError(error->message)
        : body
            ? linuxHttpResponse(context->message, body)
            : nativeError("HTTP response body was unavailable.");
    if (error) {
        g_error_free(error);
    }
    if (body) {
        g_bytes_unref(body);
    }
    context->view->resolve(context->id, 0, response);
    g_object_unref(context->message);
    g_object_unref(context->session);
}

static void startLinuxHttpRequest(
    webview::webview& view,
    const std::string& id,
    const std::string& params
) {
    try {
        const auto args = parseStringArguments(params);
        std::unique_ptr<JsonParser, JsonParserDeleter> parser(json_parser_new());
        JsonObject* request = loadJsonObject(requireArgument(args, 0), parser.get());
        const std::string url = json_object_has_member(request, "url")
            ? jsonStringMember(request, "url")
            : "";
        if (url.empty()) {
            throw std::runtime_error("HTTP request URL is required.");
        }

        const std::string method = json_object_has_member(request, "method")
            ? jsonStringMember(request, "method")
            : "GET";
        SoupMessage* message = soup_message_new(method.c_str(), url.c_str());
        if (!message) {
            throw std::runtime_error("Invalid HTTP method or URL.");
        }

        JsonNode* headersNode = json_object_get_member(request, "headers");
        if (headersNode && JSON_NODE_HOLDS_OBJECT(headersNode)) {
            JsonObject* headers = json_node_get_object(headersNode);
            GList* names = json_object_get_members(headers);
            for (GList* item = names; item; item = item->next) {
                const char* name = static_cast<const char*>(item->data);
                const std::string value = jsonStringMember(headers, name);
                soup_message_headers_append(
                    soup_message_get_request_headers(message),
                    name,
                    value.c_str()
                );
            }
            g_list_free(names);
        }

        JsonNode* bodyNode = json_object_get_member(request, "body");
        if (bodyNode && !JSON_NODE_HOLDS_NULL(bodyNode)) {
            const std::string body = JSON_NODE_HOLDS_VALUE(bodyNode) &&
                    json_node_get_value_type(bodyNode) == G_TYPE_STRING
                ? json_node_get_string(bodyNode)
                : serializeJsonNode(bodyNode);
            GBytes* bytes = g_bytes_new(body.data(), body.size());
            const char* contentType = soup_message_headers_get_one(
                soup_message_get_request_headers(message),
                "Content-Type"
            );
            soup_message_set_request_body_from_bytes(
                message,
                contentType ? contentType : "application/json",
                bytes
            );
            g_bytes_unref(bytes);
        }

        SoupSession* session = soup_session_new();
        g_object_set(session, "timeout", 60, nullptr);
        auto* context = new NativeHttpContext{ &view, id, session, message };
        soup_session_send_and_read_async(
            session,
            message,
            G_PRIORITY_DEFAULT,
            nullptr,
            finishLinuxHttpRequest,
            context
        );
    } catch (const std::exception& error) {
        view.resolve(id, 0, nativeError(error.what()));
    }
}

${linuxSecureStoreCryptoSource}
${linuxSecureStoreAvailabilitySource}

static std::string handleLinuxSecureStore(const std::string& requestText) {
    try {
        std::unique_ptr<JsonParser, JsonParserDeleter> requestParser(json_parser_new());
        JsonObject* request = loadJsonObject(requestText, requestParser.get());
        const std::string command = jsonStringMember(request, "subcommand");
        if (command == "isAvailable") {
            return linuxSecureStoreAvailable() ? "true" : "false";
        }
        if (!linuxSecureStoreAvailable()) {
            throw std::runtime_error(
                "Set VADERJS_SECURE_STORE_KEY to a persistent 64-character hexadecimal key."
            );
        }

        const std::string stored = loadLinuxSecureStore();
        std::unique_ptr<JsonParser, JsonParserDeleter> storeParser(json_parser_new());
        JsonObject* store = loadJsonObject(stored, storeParser.get());

        if (command == "getAll") {
            return serializeJsonNode(json_parser_get_root(storeParser.get()));
        }
        if (command == "clear") {
            GList* keys = json_object_get_members(store);
            for (GList* item = keys; item; item = item->next) {
                json_object_remove_member(
                    store,
                    static_cast<const char*>(item->data)
                );
            }
            g_list_free(keys);
            saveLinuxSecureStore(serializeJsonNode(json_parser_get_root(storeParser.get())));
            return "true";
        }

        const std::string key = jsonStringMember(request, "key");
        if (key.empty()) {
            throw std::runtime_error("Secure storage key cannot be empty.");
        }
        if (command == "get") {
            JsonNode* value = json_object_get_member(store, key.c_str());
            return value ? serializeJsonNode(value) : "null";
        }
        if (command == "set") {
            JsonNode* value = json_object_get_member(request, "value");
            if (!value) {
                throw std::runtime_error("Secure storage value is required.");
            }
            json_object_set_member(store, key.c_str(), json_node_copy(value));
            saveLinuxSecureStore(serializeJsonNode(json_parser_get_root(storeParser.get())));
            return "true";
        }
        if (command == "delete") {
            const gboolean removed = json_object_has_member(store, key.c_str());
            if (removed) {
                json_object_remove_member(store, key.c_str());
                saveLinuxSecureStore(serializeJsonNode(json_parser_get_root(storeParser.get())));
            }
            return removed ? "true" : "false";
        }
        throw std::runtime_error("Unsupported secure storage command: " + command);
    } catch (const std::exception& error) {
        return nativeError(error.what());
    }
}

static void bindLinuxNativeApis(webview::webview& view) {
    view.bind("getPlatform", [](const std::string&) {
        return jsonString("linux");
    });
    view.bind("__vaderLinuxReadFile", [](const std::string& params) {
        try {
            return linuxReadFile(requireArgument(parseStringArguments(params), 0));
        } catch (const std::exception& error) {
            return nativeError(error.what());
        }
    });
    view.bind("__vaderLinuxWriteFile", [](const std::string& params) {
        try {
            const auto args = parseStringArguments(params);
            return std::string(
                writeFile(requireArgument(args, 0), requireArgument(args, 1))
                ? "true"
                : "false"
            );
        } catch (const std::exception& error) {
            return nativeError(error.what());
        }
    });
    view.bind("__vaderLinuxDeleteFile", [](const std::string& params) {
        try {
            std::error_code error;
            const bool removed = fs::remove(
                requireArgument(parseStringArguments(params), 0),
                error
            );
            if (error) {
                throw std::runtime_error(error.message());
            }
            return std::string(removed ? "true" : "false");
        } catch (const std::exception& error) {
            return nativeError(error.what());
        }
    });
    view.bind("__vaderLinuxListDir", [](const std::string& params) {
        try {
            return linuxListDir(requireArgument(parseStringArguments(params), 0));
        } catch (const std::exception& error) {
            return nativeError(error.what());
        }
    });
    view.bind("__vaderLinuxSetWindowSize", [&view](const std::string& params) {
        try {
            const auto args = parseStringArguments(params);
            const int width = std::stoi(requireArgument(args, 0));
            const int height = std::stoi(requireArgument(args, 1));
            if (width <= 0 || height <= 0) {
                throw std::runtime_error("Window dimensions must be positive.");
            }
            view.set_size(width, height, WEBVIEW_HINT_NONE);
            return std::string("true");
        } catch (const std::exception& error) {
            return nativeError(error.what());
        }
    });
    view.bind("__vaderLinuxCloseApp", [&view](const std::string&) {
        view.terminate();
        return std::string("true");
    });
    view.bind("__vaderLinuxOpenExternal", [](const std::string& params) {
        try {
            return linuxOpenExternal(
                requireArgument(parseStringArguments(params), 0),
                false
            );
        } catch (const std::exception& error) {
            return nativeError(error.what());
        }
    });
    view.bind("__vaderLinuxShowInFolder", [](const std::string& params) {
        try {
            return linuxOpenExternal(
                requireArgument(parseStringArguments(params), 0),
                true
            );
        } catch (const std::exception& error) {
            return nativeError(error.what());
        }
    });
    view.bind("__vaderLinuxSecureStore", [](const std::string& params) {
        try {
            return handleLinuxSecureStore(
                requireArgument(parseStringArguments(params), 0)
            );
        } catch (const std::exception& error) {
            return nativeError(error.what());
        }
    });
    view.bind(
        "__vaderLinuxNativeHttp",
        [&view](std::string id, std::string params, void*) {
            startLinuxHttpRequest(view, id, params);
        },
        nullptr
    );
}
`;

    if (!source.includes("namespace fs = std::filesystem;")) {
        throw new Error(
            "Linux native template is missing its filesystem namespace declaration."
        );
    }

    const hasEmbeddedServer =
        source.includes("serveEmbeddedResource(") &&
        source.includes("startEmbeddedResourceServer(");
    if (!hasEmbeddedServer) {
        source = source.replace(
            "namespace fs = std::filesystem;",
            `namespace fs = std::filesystem;\n${embeddedServerSource}`
        );
    }

    source = source.replace(
        /(^|[^A-Za-z0-9_.])w\.bind\("(?:readFile|writeFile|getPlatform|listDir)",[\s\S]*?\}\s*\);\s*/g,
        "$1"
    );

    if (!source.includes("int main() {")) {
        throw new Error("Linux native template is missing main().");
    }

    const countOccurrences = (text: string) =>
        source.split(text).length - 1;
    const bridgeDefinition = "static void bindLinuxNativeApis(";
    const bridgeDefinitionCount = countOccurrences(bridgeDefinition);
    // Older binary templates may already contain this bridge.
    if (bridgeDefinitionCount > 1) {
        const duplicateBridgeMarkers = [
            "struct JsonParserDeleter {",
            "static void startLinuxHttpRequest(",
            "static std::string handleLinuxSecureStore("
        ];
        const hasDuplicateBridgeBlocks = duplicateBridgeMarkers.every(
            marker => countOccurrences(marker) === bridgeDefinitionCount
        );
        const lastBridgeStart = source.lastIndexOf(duplicateBridgeMarkers[0]);
        const mainIndex = source.indexOf("int main() {");

        if (!hasDuplicateBridgeBlocks || lastBridgeStart >= mainIndex) {
            throw new Error(
                "Linux template contains duplicate native bridge code that cannot be safely normalized."
            );
        }

        source = source.slice(0, lastBridgeStart) + source.slice(mainIndex);
    }

    const hasNativeBridge = source.includes(bridgeDefinition);
    if (hasNativeBridge) {
        const requiredBridgeSymbols = [
            "__vaderLinuxReadFile",
            "__vaderLinuxWriteFile",
            "__vaderLinuxDeleteFile",
            "__vaderLinuxListDir",
            "__vaderLinuxSecureStore",
            "__vaderLinuxNativeHttp"
        ];
        const missingBridgeSymbols = requiredBridgeSymbols.filter(
            symbol => !source.includes(symbol)
        );
        if (missingBridgeSymbols.length > 0) {
            throw new Error(
                `Linux template has an incomplete native bridge (missing ${missingBridgeSymbols.join(", ")}).`
            );
        }
    } else {
        source = source.replace(
            "int main() {",
            `${nativeBridgeSource}\nint main() {`
        );
    }

    const openExternalPattern =
        /static std::string linuxOpenExternal\(std::string target, bool reveal\) \{[\s\S]*?\n\}/;
    if (!openExternalPattern.test(source)) {
        throw new Error("Linux native bridge is missing linuxOpenExternal().");
    }
    source = source.replace(openExternalPattern, linuxOpenExternalSource);
    if (!source.includes("static bool launchExternalCommand(")) {
        source = source.replace(
            linuxOpenExternalSource,
            `${linuxExternalCommandSource}\n\n${linuxOpenExternalSource}`
        );
    }

    const secureStoreImplementationPattern =
        /(?:static const SecretSchema VADER_SECRET_SCHEMA = \{|struct LinuxSecureStoreKey \{)[\s\S]*?(?=static bool linuxSecureStoreAvailable\(\))/;
    if (!secureStoreImplementationPattern.test(source)) {
        throw new Error(
            "Linux native bridge is missing its secure-store implementation."
        );
    }
    source = source.replace(
        secureStoreImplementationPattern,
        `${linuxSecureStoreCryptoSource}\n\n`
    );

    const secureStoreAvailabilityPattern =
        /static bool linuxSecureStoreAvailable\(\) \{[\s\S]*?\n\}/;
    if (!secureStoreAvailabilityPattern.test(source)) {
        throw new Error(
            "Linux native bridge is missing linuxSecureStoreAvailable()."
        );
    }
    source = source.replace(
        secureStoreAvailabilityPattern,
        linuxSecureStoreAvailabilitySource
    );
    source = source.replace(
        "No system Secret Service is available for secure storage.",
        "Set VADERJS_SECURE_STORE_KEY to a persistent 64-character hexadecimal key."
    );
    source = source.replace("#include <libsecret/secret.h>", "");

    if (!source.includes("webview::webview w(true, nullptr);")) {
        throw new Error("Linux native template is missing its WebView instance.");
    }

    const bindCallPattern = /^[ \t]*bindLinuxNativeApis\(w\);[ \t]*\r?\n?/gm;
    const bindCallCount = (source.match(bindCallPattern) || []).length;
    if (bindCallCount > 1) {
        source = source.replace(bindCallPattern, "");
    }
    if (bindCallCount !== 1) {
        source = source.replace(
            "webview::webview w(true, nullptr);",
            "webview::webview w(true, nullptr);\n    bindLinuxNativeApis(w);"
        );
    }

    if (
        !source.includes('view.bind("getPlatform"') &&
        !source.includes('w.bind("getPlatform"')
    ) {
        source = source.replace(
            /(^[ \t]*bindLinuxNativeApis\(w\);[ \t]*$)/m,
            `$1\n    w.bind("getPlatform", [](const std::string&) { return jsonString("linux"); });`
        );
    }

    const platformInit =
        `w.init(R"(window.__VADER_NATIVE_PLATFORM__ = "linux";)");`;
    const initBlockPattern =
        /^[ \t]*w\.init\(R"\([\s\S]*?\)"\);[ \t]*\r?\n?/gm;
    source = source.replace(initBlockPattern, "");
    source = source.replace(
        /(^[ \t]*bindLinuxNativeApis\(w\);[ \t]*$)/m,
        `$1\n    ${platformInit}`
    );
    if (
        (source.match(/window\.__VADER_NATIVE_PLATFORM__/g) || []).length !== 1
    ) {
        throw new Error("Failed to inject exactly one Linux platform marker.");
    }

    const hasEmbeddedNavigation =
        source.includes("startEmbeddedResourceServer()") &&
        source.includes('"http://127.0.0.1:"');
    const navigationBlock =
        /std::string path =\s*"file:\/\/"\s*\+\s*fs::absolute\("\$filePath"\)\.string\(\);\s*w\.navigate\(path\);\s*w\.run\(\);/;

    if (!hasEmbeddedNavigation && !navigationBlock.test(source)) {
        throw new Error(
            "Linux native template must contain embedded localhost navigation or the legacy $filePath navigation block."
        );
    }

    if (!hasEmbeddedNavigation) {
        source = source.replace(
            navigationBlock,
            `SoupServer* embeddedServer = nullptr;

#if VADER_DEV
    w.navigate(VADER_DEV_URL);
#else
    embeddedServer = startEmbeddedResourceServer();
    if (!embeddedServer) {
        return 1;
    }

    GSList* serverUris = soup_server_get_uris(embeddedServer);
    if (!serverUris || !serverUris->data) {
        std::cerr << "Embedded frontend server did not provide a local URL."
                  << std::endl;
        if (serverUris) {
            for (GSList* item = serverUris; item; item = item->next) {
                g_uri_unref(static_cast<GUri*>(item->data));
            }
            g_slist_free(serverUris);
        }
        soup_server_disconnect(embeddedServer);
        g_object_unref(embeddedServer);
        return 1;
    }

    GUri* serverUri = static_cast<GUri*>(serverUris->data);
    const int serverPort = g_uri_get_port(serverUri);
    for (GSList* item = serverUris; item; item = item->next) {
        g_uri_unref(static_cast<GUri*>(item->data));
    }
    g_slist_free(serverUris);

    if (serverPort <= 0) {
        std::cerr << "Embedded frontend server returned an invalid port."
                  << std::endl;
        soup_server_disconnect(embeddedServer);
        g_object_unref(embeddedServer);
        return 1;
    }

    w.navigate(
        "http://127.0.0.1:" + std::to_string(serverPort) + "/"
    );
#endif

    w.run();

    if (embeddedServer) {
        soup_server_disconnect(embeddedServer);
        g_object_unref(embeddedServer);
    }`
        );
    }

    // Replace template placeholder if present.
    if (source.includes("$title")) {

        source = source.replace(
            /\$title/g,
            escapedTitle
        );

    } else {

        // Otherwise patch the existing set_title call.
        source = source.replace(
            /w\.set_title\s*\(\s*"[^"]*"\s*\)\s*;/,
            `w.set_title("${escapedTitle}");`
        );

    }

    if (source.includes("$title")) {
        throw new Error(
            "Failed to replace the application title."
        );
    }

    if (source !== originalSource) {
        await fs.writeFile(
            sourceCpp,
            source,
            "utf8"
        );
    }

    logSuccess("Native C++ source patched.");
}

/* --------------------------- Resource Generation --------------------------- */
async function findNativeProjectDir(rootDir: string): Promise<string> {
    const candidates = [
        rootDir,
        path.join(rootDir, "linux"),
        path.join(rootDir, "src"),
        path.join(rootDir, "linux", "src"),
    ];

    for (const dir of candidates) {
        try {
            await fs.access(path.join(dir, "view.cpp"));
            return dir;
        } catch {
            // Try the next candidate.
        }
    }

    throw new Error(
        `Could not find view.cpp after loading Linux template. Checked:\n${candidates.join("\n")}`
    );
}
 
export  async function openLinuxApp(
    executablePath: string,
    _devServerPort: number
): Promise<void> {
    const distro = REQUIRED_WSL_DISTRO;

    logStep("Launching Linux application...");

    try {
        // Convert the Windows executable path into a WSL path.
        const linuxExecutablePath = await windowsPathToWsl(
            distro,
            executablePath
        );

        logInfo(`WSL distribution: ${distro}`);
        logInfo(`Executable: ${linuxExecutablePath}`);

        // Verify that the executable exists and has execute permissions.
        await runCommand(
            WSL_EXE,
            [
                "--distribution",
                distro,
                "--exec",
                "test",
                "-x",
                linuxExecutablePath
            ]
        );

        logSuccess("Linux executable verified.");

        // Launch the native Linux application.
        const app = spawn(
            WSL_EXE,
            [
                "--distribution",
                distro,
                "--exec",
                linuxExecutablePath
            ],
            {
                windowsHide: true,
                stdio: "inherit"
            }
        );

        app.once("error", error => {
            console.error(
                `Failed to launch Linux application: ${error.message}`
            );
        });

        app.once("close", (code, signal) => {
            if (signal) {
                logInfo(`Linux application closed by ${signal}.`);
                return;
            }

            if (code === 0) {
                logSuccess("Linux application closed successfully.");
            } else {
                console.error(
                    `Linux application exited with code ${code}.`
                );
            }
        });

    } catch (error) {
        const message = error instanceof Error
            ? error.message
            : String(error);

        console.error(`Linux launch failed: ${message}`);

        throw error;
    }
}

async function embedFrontend(projectDir: string, isDev = false) {

    const indexFile = path.join(
        DIST_DIR,
        "index.html"
    );

    await fs.access(indexFile);

    logStep("Embedding frontend resources...");
 
    if(!isDev) {
        logInfo("Generating embedded resources...");
        await generateResources(
        DIST_DIR,
        projectDir
    );
    }
     

    await fs.access(
        path.join(projectDir, "resources.cpp")
    );

    await fs.access(
        path.join(projectDir, "resources.h")
    );

    logSuccess("Frontend embedded into C++ resources.");
}

async function findSystemWebviewIncludeRoot(): Promise<string> {
    const configuredRoot = process.env.WEBVIEW_INCLUDE_DIR;
    const candidates = configuredRoot
        ? [path.resolve(configuredRoot)]
        : ["/usr/local/include", "/usr/include"];

    for (const includeRoot of candidates) {
        try {
            await fs.access(
                path.join(includeRoot, "webview", "webview.h")
            );
            return includeRoot;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                throw error;
            }
        }
    }

    const searched = candidates.join(", ");
    throw new Error(
        `System WebView C++ headers not found (searched: ${searched}). Install webview/webview.h under an include root or set WEBVIEW_INCLUDE_DIR to that root.`
    );
}
async function getWindowsHostGateway(): Promise<string> {
    const result = await runWslCapture([
        "--distribution",
        "Ubuntu-24.04",
        "--exec",
        "bash",
        "-lc",
        "ip route show default"
    ]);

    const match = result.match(/\bdefault via ([\d.]+)/);

    if (!match) {
        throw new Error("Unable to detect Windows host gateway.");
    }

    return match[1];
}
/* --------------------------- Native Compilation --------------------------- */


async function compileLinux(
    projectDir: string,
    outputDir: string,
    isDev: boolean
): Promise<string> {

    const config = await getLinuxConfig();

    const sourceCpp = path.join(projectDir, "view.cpp");
    const resourcesCpp = path.join(projectDir, "resources.cpp");

    await fs.access(sourceCpp);
    await fs.access(resourcesCpp);

    const packages = config.pkgConfigPackages || [];

    const flags = await captureCommand(
        "pkg-config",
        ["--cflags", "--libs", ...packages],
        projectDir
    );

    const webviewIncludeRoot = await findSystemWebviewIncludeRoot();

    await fs.mkdir(outputDir, {
        recursive: true
    });

    const binaryName = linuxPackageIdentifier(
        config.binaryName || "app"
    );

    const outputBinary = path.join(
        outputDir,
        binaryName
    );

    // Resolve the Windows host only for development builds.
    const devHost = isDev
        ? await getWindowsHostGateway()
        : "";

    const devPort = config.port || 5000;

    const devUrl = isDev
        ? `http://${devHost}:${devPort}`
        : "";

    const args = [
        "-std=c++17",

        config.buildProfile === "Debug"
            ? "-g"
            : "-O2",

        `-I${webviewIncludeRoot}`,

        `-DVADER_DEV=${isDev ? 1 : 0}`,

        `-DVADER_DEV_URL=${JSON.stringify(devUrl)}`,

        sourceCpp,
        resourcesCpp,

        "-o",
        outputBinary,

        ...flags.split(/\s+/).filter(Boolean)
    ];

    logStep("Compiling C++ application...");

    logInfo(`Compiler: ${config.compiler}`);

    if (isDev) {
        logInfo(`Windows host gateway: ${devHost}`);
        logInfo(`Development server URL: ${devUrl}`);
    }

    await runCommand(
        config.compiler || "g++",
        args,
        projectDir
    );

    await fs.chmod(outputBinary, 0o755);

    logSuccess(
        `Native executable compiled: ${outputBinary}`
    );

    return outputBinary;
}


/* --------------------------- Release Publishing --------------------------- */

async function publishLinux(outputBinary: string) {

    await fs.mkdir(APPDIR_BIN_DIR, {
        recursive: true
    });

    const binaryName = path.basename(outputBinary);

    const releaseBinary = path.join(
        APPDIR_BIN_DIR,
        binaryName
    );

    // Overwrite only the final executable.
    // No recursive deletion of the existing release.
    await fs.copyFile(
        outputBinary,
        releaseBinary
    );

    try {
        await fs.chmod(releaseBinary, 0o755);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const isWslWindowsMount =
            process.platform === "linux" &&
            Boolean(process.env.WSL_DISTRO_NAME) &&
            /^\/mnt\/[a-z](?:\/|$)/i.test(path.resolve(releaseBinary));

        if (code !== "EPERM" || !isWslWindowsMount) {
            throw error;
        }

        logInfo(
            "Could not set executable permissions on the WSL Windows mount; installer packages set the executable mode during installation."
        );
    }

    logSuccess(
        `Release executable published: ${releaseBinary}`
    );

    return releaseBinary;
}

interface LinuxPackageDetails {
    name: string;
    displayName: string;
    description: string;
    maintainer: string;
    debVersion: string;
    rpmVersion: string;
    debArch: string;
    rpmArch: string;
    binaryName: string;
}

const PACKAGE_ARCHITECTURES: Record<string, { deb: string; rpm: string }> = {
    x64: { deb: "amd64", rpm: "x86_64" },
    arm64: { deb: "arm64", rpm: "aarch64" },
    arm: { deb: "armhf", rpm: "armv7hl" },
    ia32: { deb: "i386", rpm: "i686" }
};

function packageDetails(
    config: Config,
    linuxConfig: LinuxConfig,
    binaryPath: string
): LinuxPackageDetails {
    const displayName = (
        config.app?.name ||
        linuxConfig.binaryName ||
        "VaderJSApp"
    ).trim() || "VaderJSApp";
    const name = linuxPackageIdentifier(displayName);
    const rawVersion = config.app?.version?.name || "1.0.0";

    if (!/^[0-9][A-Za-z0-9.+~-]*$/.test(rawVersion)) {
        throw new Error(
            `Invalid Linux package version "${rawVersion}". Use a version beginning with a number and containing only letters, numbers, ".", "+", "~", or "-".`
        );
    }

    const architecture = PACKAGE_ARCHITECTURES[process.arch];
    if (!architecture) {
        throw new Error(
            `Linux packages are not configured for architecture "${process.arch}".`
        );
    }

    const description = (
        config.app?.description ||
        `${displayName} desktop application`
    ).replace(/[\r\n\t]+/g, " ").trim();
    const maintainer =
        linuxConfig.maintainer?.replace(/[\r\n\t]+/g, " ").trim() ||
        "Unknown <unknown@example.invalid>";

    return {
        name,
        displayName,
        description,
        maintainer,
        debVersion: rawVersion.replace(/-/g, "~"),
        rpmVersion: rawVersion.replace(/-/g, "."),
        debArch: architecture.deb,
        rpmArch: architecture.rpm,
        binaryName: path.basename(binaryPath)
    };
}

function desktopValue(value: string): string {
    return value
        .replace(/\\/g, "\\\\")
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/\t/g, "\\t");
}

function desktopEntry(details: LinuxPackageDetails): string {
    return [
        "[Desktop Entry]",
        "Type=Application",
        `Name=${desktopValue(details.displayName)}`,
        `Comment=${desktopValue(details.description)}`,
        `Exec=${details.binaryName}`,
        "Terminal=false",
        "Categories=Utility;",
        ""
    ].join("\n");
}

function rpmSpecValue(value: string): string {
    return value
        .replace(/%/g, "%%")
        .replace(/[\r\n\t]+/g, " ")
        .trim();
}

async function commandAvailable(command: string): Promise<boolean> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, ["--version"], { stdio: "ignore" });

        child.once("error", error => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                resolve(false);
            } else {
                reject(error);
            }
        });

        child.once("close", code => resolve(code === 0));
    });
}

async function createDebPackage(
    outputBinary: string,
    releaseDir: string,
    workDir: string,
    details: LinuxPackageDetails
): Promise<string> {
    const packageRoot = path.join(workDir, "deb-root");
    const controlDir = path.join(packageRoot, "DEBIAN");
    const applicationsDir = path.join(
        packageRoot,
        "usr",
        "share",
        "applications"
    );
    const desktopFileName = `${details.name}.desktop`;
    const controlFile = [
        `Package: ${details.name}`,
        `Version: ${details.debVersion}`,
        `Section: utils`,
        "Priority: optional",
        `Architecture: ${details.debArch}`,
        `Maintainer: ${details.maintainer}`,
        `Depends: libc6, libstdc++6, libgcc-s1, libgtk-3-0, libwebkit2gtk-4.1-0, libsoup-3.0-0, libjson-glib-1.0-0, libssl3 | libssl3t64`,
        `Description: ${details.description}`,
        ""
    ].join("\n");
    const packagePath = path.join(
        releaseDir,
        `${details.name}_${details.debVersion}_${details.debArch}.deb`
    );

    await fs.mkdir(controlDir, { recursive: true });
    await fs.mkdir(applicationsDir, { recursive: true });
    await fs.mkdir(path.join(packageRoot, "usr", "bin"), {
        recursive: true
    });
    await fs.copyFile(
        outputBinary,
        path.join(packageRoot, "usr", "bin", details.binaryName)
    );
    await fs.chmod(
        path.join(packageRoot, "usr", "bin", details.binaryName),
        0o755
    );
    await fs.writeFile(path.join(controlDir, "control"), controlFile, "utf8");
    await fs.writeFile(
        path.join(applicationsDir, desktopFileName),
        desktopEntry(details),
        "utf8"
    );

    await runCommand("dpkg-deb", [
        "--build",
        "--root-owner-group",
        packageRoot,
        packagePath
    ]);

    return packagePath;
}

async function createRpmPackage(
    outputBinary: string,
    releaseDir: string,
    workDir: string,
    details: LinuxPackageDetails
): Promise<string> {
    const topDir = path.join(workDir, "rpm");
    const sourceDir = path.join(topDir, "SOURCES");
    const specDir = path.join(topDir, "SPECS");
    const desktopFileName = `${details.name}.desktop`;
    const sourceBinary = path.join(sourceDir, details.binaryName);
    const sourceDesktop = path.join(sourceDir, desktopFileName);
    const specFile = path.join(specDir, `${details.name}.spec`);
    const spec = [
        `Name: ${details.name}`,
        `Version: ${details.rpmVersion}`,
        "Release: 1%{?dist}",
        `Summary: ${rpmSpecValue(details.description)}`,
        "License: LicenseRef-Unknown",
        `BuildArch: ${details.rpmArch}`,
        "Requires: gtk3",
        "Requires: webkit2gtk4.1",
        "Requires: libsoup3",
        "Requires: json-glib",
        "Requires: openssl-libs",
        `Source0: ${details.binaryName}`,
        `Source1: ${desktopFileName}`,
        "",
        `%description`,
        rpmSpecValue(details.description),
        "",
        "%prep",
        "",
        "%build",
        "",
        "%install",
        `install -D -m 0755 "%{SOURCE0}" "%{buildroot}/usr/bin/${details.binaryName}"`,
        `install -D -m 0644 "%{SOURCE1}" "%{buildroot}/usr/share/applications/${desktopFileName}"`,
        "",
        "%files",
        `/usr/bin/${details.binaryName}`,
        `/usr/share/applications/${desktopFileName}`,
        ""
    ].join("\n");

    await fs.mkdir(sourceDir, { recursive: true });
    await fs.mkdir(specDir, { recursive: true });
    await fs.mkdir(path.join(topDir, "BUILD"), { recursive: true });
    await fs.mkdir(path.join(topDir, "BUILDROOT"), { recursive: true });
    await fs.mkdir(path.join(topDir, "RPMS"), { recursive: true });
    await fs.mkdir(path.join(topDir, "SRPMS"), { recursive: true });
    await fs.copyFile(outputBinary, sourceBinary);
    await fs.writeFile(sourceDesktop, desktopEntry(details), "utf8");
    await fs.writeFile(specFile, spec, "utf8");

    await runCommand("rpmbuild", [
        "--define",
        `_topdir ${topDir}`,
        "-bb",
        specFile
    ]);

    const rpmOutputDir = path.join(topDir, "RPMS", details.rpmArch);
    const rpmFiles = (await fs.readdir(rpmOutputDir))
        .filter(file =>
            file.startsWith(`${details.name}-${details.rpmVersion}-1.`) &&
            file.endsWith(".rpm")
        );

    if (rpmFiles.length !== 1) {
        throw new Error(
            `Expected one RPM package in ${rpmOutputDir}, found ${rpmFiles.length}.`
        );
    }

    const packagePath = path.join(releaseDir, rpmFiles[0]);
    await fs.copyFile(path.join(rpmOutputDir, rpmFiles[0]), packagePath);
    return packagePath;
}

async function packageLinux(outputBinary: string): Promise<string[]> {
    const config: Config = await loadConfig();
    const linuxConfig = await getLinuxConfig();
    const details = packageDetails(config, linuxConfig, outputBinary);
    const hasDpkgDeb = await commandAvailable("dpkg-deb");
    const hasRpmBuild = await commandAvailable("rpmbuild");
    const artifacts: string[] = [];

    if (!hasDpkgDeb && !hasRpmBuild) {
        throw new Error(
            "Could not create a Linux installer package: install dpkg-deb (dpkg-dev) and/or rpmbuild (rpm-build), then rerun linux:build."
        );
    }

    if (!linuxConfig.maintainer?.trim()) {
        logInfo(
            "Set platforms.linux.maintainer to your name and email before publishing the Debian package."
        );
    }

    const workDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "vaderjs-linux-packages-")
    );

    try {
        await fs.mkdir(RELEASE_DIR, { recursive: true });

        if (hasDpkgDeb) {
            const debPath = await createDebPackage(
                outputBinary,
                RELEASE_DIR,
                workDir,
                details
            );
            artifacts.push(debPath);
            logSuccess(`Debian package created: ${debPath}`);
        } else {
            logInfo("Skipping .deb: dpkg-deb was not found.");
        }

        if (hasRpmBuild) {
            const rpmPath = await createRpmPackage(
                outputBinary,
                RELEASE_DIR,
                workDir,
                details
            );
            artifacts.push(rpmPath);
            logSuccess(`RPM package created: ${rpmPath}`);
        } else {
            logInfo("Skipping .rpm: rpmbuild was not found.");
        }
    } finally {
        await fs.rm(workDir, { recursive: true, force: true });
    }

    return artifacts;
}

async function findLinuxProjectDir(root: string): Promise<string> {
  const candidates = [
    root,
    path.join(root, "linux"),
    path.join(root, "src", "linux"),
  ];

  for (const dir of candidates) {
    try {
      await fs.access(path.join(dir, "view.cpp"));
      return dir;
    } catch {
      // Try the next candidate.
    }
  }

  throw new Error(
    `Could not find view.cpp in Linux template. Checked:\n${candidates.join("\n")}`
  );
}
/* --------------------------- Main Build --------------------------- */

const WSL_EXE = "wsl.exe";
const WSL_RESULT_MARKER = "__VADERJS_WSL_RESULT__";

interface WslBuildResult {
    output: string;
}

async function runWslCapture(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = spawn(WSL_EXE, args, {
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"]
        });

        let stdout = "";
        let stderr = "";

        child.stdout.on("data", data => {
            stdout += data.toString();
        });

        child.stderr.on("data", data => {
            stderr += data.toString();
        });

        child.once("error", error => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                reject(new Error(
                    "Windows Subsystem for Linux was not found. Install it with: wsl --install -d Ubuntu"
                ));
                return;
            }

            reject(error);
        });

        child.once("close", code => {
            if (code === 0) {
                resolve(stdout.trim());
                return;
            }

            reject(new Error(
                stderr.trim() ||
                stdout.trim() ||
                `WSL exited with code ${code}`
            ));
        });
    });
}



/**
 * WSL's --list output is UTF-16LE on Windows.
 * Convert it into a list of installed distributions.
 */
async function getWslDistributions(): Promise<string[]> {
    const output = await new Promise<string>((resolve, reject) => {
        const child = spawn(WSL_EXE, ["--list", "--quiet"], {
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"]
        });

        let stdout = Buffer.alloc(0);
        let stderr = "";

        child.stdout.on("data", data => {
            stdout = Buffer.concat([stdout, data]);
        });

        child.stderr.on("data", data => {
            stderr += data.toString();
        });

        child.once("error", error => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                reject(new Error(
                    "WSL is not installed. Install it with: wsl --install -d Ubuntu"
                ));
                return;
            }

            reject(error);
        });

        child.once("close", code => {
            if (code !== 0) {
                reject(new Error(
                    stderr.trim() || "Unable to list WSL distributions."
                ));
                return;
            }

            resolve(stdout.toString("utf16le"));
        });
    });

    return output
        .replace(/\0/g, "")
        .replace(/^\uFEFF/, "")
        .split(/\r?\n/)
        .map(value => value.trim())
        .filter(Boolean);
}

/**
 * Finds an installed WSL distribution that has Node.js available.
 */

async function getWslBunPath(distro: string): Promise<string> {
    const bunPath = await runWslCapture([
        "--distribution",
        distro,
        "--exec",
        "bash",
        "-lc",
        'if [ -x "$HOME/.bun/bin/bun" ]; then printf "%s" "$HOME/.bun/bin/bun"; elif command -v bun >/dev/null 2>&1; then command -v bun; else exit 127; fi'
    ]);

    if (!bunPath) {
        throw new Error("Bun was not found inside WSL.");
    }

    return bunPath;
}

const REQUIRED_WSL_DISTRO = "Ubuntu-24.04";

async function detectUsableWSL(): Promise<string> {
    const distributions = await getWslDistributions();

    const distro = distributions.find(
        name => name.toLowerCase() === REQUIRED_WSL_DISTRO.toLowerCase()
    );

    console.log(`Detected WSL distributions: ${distributions.join(", ")}`);
    if (!distro) {
        throw new Error(
            `VaderJS Linux builds require ${REQUIRED_WSL_DISTRO}.\n\n` +
            `Installed WSL distributions:\n` +
            `${distributions.length ? distributions.join("\n") : "(none)"}\n\n` +
            `Install the required distribution with:\n` +
            `wsl --install -d ${REQUIRED_WSL_DISTRO}`
        );
    }

    try {
        const bunPath = await getWslBunPath(distro);
        const version = await runWslCapture([
            "--distribution",
            distro,
            "--exec",
            bunPath,
            "--version"
        ]);

        logInfo(`Using ${distro}`);
        logInfo(`Bun version: ${version}`);

        return distro;
    } catch (error) {
        throw new Error(
            `Bun is not installed or could not run inside ${REQUIRED_WSL_DISTRO}.\n\n` +
            `Install Bun inside Ubuntu 24.04:\n` +
            `curl -fsSL https://bun.sh/install | bash\n\n` +
            `Then verify:\n` +
            `~/.bun/bin/bun --version\n\n` +
            `Details: ${(error as Error).message}`
        );
    }
}


/**
 * Converts a Windows filesystem path into its WSL equivalent.
 */
async function windowsPathToWsl(
    distro: string,
    windowsPath: string
): Promise<string> {
    return runWslCapture([
        "--distribution",
        distro,
        "--exec",
        "wslpath",
        "-a",
        windowsPath
    ]);
}

/**
 * Converts a WSL filesystem path into a Windows-accessible path.
 */
async function wslPathToWindows(
    distro: string,
    linuxPath: string
): Promise<string> {
    return runWslCapture([
        "--distribution",
        distro,
        "--exec",
        "wslpath",
        "-w",
        linuxPath
    ]);
}

/**
 * Runs this build module inside WSL.
 *
 * The module is imported after changing to the project directory,
 * so PROJECT_ROOT and all existing build paths resolve in Linux.
 */
 
async function runLinuxBuildInWSL(
    isDev = false
): Promise<string> {
    // Find a WSL distribution that has Bun installed.
    const distro = await detectUsableWSL();

    // Find Bun inside that distribution.
    const bunPath = await getWslBunPath(distro);

    // Convert Windows paths to Linux paths.
    const linuxModulePath = await windowsPathToWsl(
        distro,
        fileURLToPath(import.meta.url)
    );

    const linuxProjectRoot = await windowsPathToWsl(
        distro,
        PROJECT_ROOT
    );

    logInfo(`Using WSL distribution: ${distro}`);
    logInfo(`Using Bun: ${bunPath}`);

    const workerScript = `
        import { pathToFileURL } from "node:url";

        const modulePath = ${JSON.stringify(linuxModulePath)};
        const projectRoot = ${JSON.stringify(linuxProjectRoot)};
        const isDev = ${JSON.stringify(isDev)};

        try {
            process.chdir(projectRoot);

            const buildModule = await import(
                pathToFileURL(modulePath).href
            );

            if (typeof buildModule.buildLinux !== "function") {
                throw new Error("Could not find the buildLinux export.");
            }

            const output = await buildModule.buildLinux(isDev);

            console.log(
                "${WSL_RESULT_MARKER}" +
                JSON.stringify({ output })
            );
        } catch (error) {
            console.error(error?.stack || error);
            process.exitCode = 1;
        }
    `;

    logStep("Starting Linux build inside WSL");

    const result = await new Promise<WslBuildResult>((resolve, reject) => {
        const child = spawn(
            WSL_EXE,
            [
                "--distribution",
                distro,
                "--exec",
                bunPath,
                "-e",
                workerScript
            ],
            {
                windowsHide: true,
                stdio: ["ignore", "pipe", "pipe"]
            }
        );

        let stdout = "";
        let stderr = "";

        child.stdout.on("data", data => {
            stdout += data.toString();
        });

        child.stderr.on("data", data => {
            stderr += data.toString();
        });

        child.once("error", reject);

        child.once("close", code => {
            const lines = stdout.split(/\r?\n/);

            const resultLine = lines.find(line =>
                line.startsWith(WSL_RESULT_MARKER)
            );

            const buildLogs = lines.filter(line =>
                !line.startsWith(WSL_RESULT_MARKER)
            ).join("\n").trim();

            if (buildLogs) console.log(buildLogs);
            if (stderr.trim()) console.error(stderr.trim());

            if (code !== 0) {
                reject(new Error(
                    `Linux build inside WSL failed with exit code ${code}.`
                ));
                return;
            }

            if (!resultLine) {
                reject(new Error(
                    "WSL build finished without returning an output path."
                ));
                return;
            }

            try {
                const parsed = JSON.parse(
                    resultLine.slice(WSL_RESULT_MARKER.length)
                ) as WslBuildResult;

                if (!parsed.output) {
                    throw new Error("Empty Linux build output path.");
                }

                resolve(parsed);
            } catch (error) {
                reject(error);
            }
        });
    });

    const windowsOutputPath = await wslPathToWindows(
        distro,
        result.output
    );

    logSuccess(`WSL Linux build completed: ${windowsOutputPath}`);

    return windowsOutputPath;
}


 
export async function buildLinux(isDev = false): Promise<string> {
    /*
     * Windows:
     * Delegate the entire Linux build to WSL.
     */
    if (process.platform === "win32") {
        return runLinuxBuildInWSL(isDev);
    }

    /*
     * Native Linux:
     * Continue using the existing Linux build pipeline.
     */
    if (process.platform !== "linux") {
        throw new Error(
            "Linux native compilation requires Linux or Windows with WSL2."
        );
    }

    logStep(`Linux Build (${isDev ? "Development" : "Production"})`);

    let stagingDir: string | undefined;

    try {
        // Refresh native template on every build.
        await initLinuxTemplate(BUILD_DIR);

        const projectDir = await findLinuxProjectDir(BUILD_DIR);

        await embedFrontend(projectDir, isDev);

        await fs.access(path.join(projectDir, "view.cpp"));

        logInfo(`Using native source: ${projectDir}`);

        await fs.access(path.join(DIST_DIR, "index.html"));

        logStep("Patching native source...");

        await patchNativeSource(projectDir);

        let outputDir: string;

        if (isDev) {
            const projectKey = createHash("sha256")
                .update(path.resolve(PROJECT_ROOT))
                .digest("hex")
                .slice(0, 12);

            outputDir = path.join(
                os.tmpdir(),
                "vaderjs-linux-dev",
                projectKey
            );
        } else {
            stagingDir = await fs.mkdtemp(
                path.join(os.tmpdir(), "vaderjs-linux-")
            );

            outputDir = path.join(stagingDir, "output");
        }

        const outputBinary = await compileLinux(
            projectDir,
            outputDir,
            isDev
        );

        if (isDev) {
            logSuccess(
                `Linux development executable built: ${outputBinary}`
            );

            return outputBinary;
        }

        const releaseBinary = await publishLinux(outputBinary);

        logStep("Creating Linux installer packages...");

        await packageLinux(releaseBinary);

        logSuccess("Linux native build completed.");

        return releaseBinary;

    } finally {
        if (stagingDir) {
            await fs.rm(stagingDir, {
                recursive: true,
                force: true
            }).catch(error => {
                logInfo(`Temporary cleanup skipped: ${error.message}`);
            });
        }
    }
} 

export default buildLinux;
