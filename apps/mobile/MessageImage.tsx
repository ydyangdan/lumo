import { NavigationModal } from "./NavigationModal";
import { useFilePreviewStyles } from "./FilePreviewChrome";
import { localize } from "./mobile-copy";
import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Image, Pressable, ScrollView, Text, View } from "react-native";
import Ionicons from "./MobileIcon";
import { connection } from "./connection";
import { useMobileTheme, createThemedStyles } from "./mobile-theme";
import { messageImageCache, type MessageImageScope } from "./message-image-cache";

type Props = {
  sessionId: string;
  messageId: string;
  reference: string;
  attachment?: boolean;
  name?: string;
  version?: string;
};
export function MessageImage({
  sessionId,
  messageId,
  reference,
  attachment = false,
  name = localize("图片", "Image"),
  version,
}: Props) {
  const { colors } = useMobileTheme();
  const s = useStyles();
  const filePreviewStyles = useFilePreviewStyles();
  const deviceId = connection.state.activeDeviceId || "";
  const scope: MessageImageScope = {
    deviceId,
    sessionId,
    messageId,
    reference,
    attachment,
    thumbnail: true,
    version,
  };
  const [thumbnail, setThumbnail] = useState("");
  const [large, setLarge] = useState("");
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [largeBusy, setLargeBusy] = useState(false);
  const generation = useRef(0);
  const thumbnailRead = useRef<AbortController | undefined>(undefined);
  const largeRead = useRef<AbortController | undefined>(undefined);
  const load = (small: boolean, signal: AbortSignal) =>
    messageImageCache.load(
      { ...scope, thumbnail: small },
      (id, args) => connection.requestToDevice(id, "get_message_image", args),
      signal,
    );
  const refresh = async () => {
    const stamp = ++generation.current;
    thumbnailRead.current?.abort();
    largeRead.current?.abort();
    const controller = new AbortController();
    thumbnailRead.current = controller;
    setError("");
    setBusy(true);
    setLargeBusy(false);
    try {
      const url = await load(true, controller.signal);
      if (stamp === generation.current) setThumbnail(url);
    } catch (e) {
      if (stamp === generation.current) setError((e as Error).message);
    } finally {
      if (stamp === generation.current) setBusy(false);
    }
  };
  useEffect(() => {
    setThumbnail("");
    setLarge("");
    setLargeBusy(false);
    setOpen(false);
    void refresh();
    let previous = connection.snapshotFor(deviceId)?.status;
    const unsubscribe = connection.subscribe(() => {
      const status = connection.snapshotFor(deviceId)?.status;
      if (status === "connected" && previous !== "connected") void refresh();
      previous = status;
    });
    return () => {
      ++generation.current;
      thumbnailRead.current?.abort();
      largeRead.current?.abort();
      unsubscribe();
    };
  }, [deviceId, sessionId, messageId, reference, attachment, version]);
  const preview = async () => {
    setOpen(true);
    if (large || largeBusy) return;
    const stamp = generation.current;
    largeRead.current?.abort();
    const controller = new AbortController();
    largeRead.current = controller;
    setLargeBusy(true);
    setError("");
    try {
      const url = await load(false, controller.signal);
      if (stamp === generation.current && largeRead.current === controller) setLarge(url);
    } catch (e) {
      if (
        stamp === generation.current &&
        largeRead.current === controller &&
        (e as Error).name !== "AbortError"
      )
        setError((e as Error).message);
    } finally {
      if (stamp === generation.current && largeRead.current === controller) setLargeBusy(false);
    }
  };
  return (
    <View style={s.root}>
      {thumbnail ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={localize("查看大图：{1}", "View full-size image: {1}", name)}
          onPress={() => void preview()}
        >
          <Image
            source={{ uri: thumbnail }}
            accessibilityLabel={name}
            style={s.thumbnail}
            resizeMode="contain"
            onError={() => {
              messageImageCache.invalidate(scope);
              setThumbnail("");
              setError(
                localize(
                  "图片显示失败，请重新加载",
                  "Could not display the image. Reload it to try again.",
                ),
              );
            }}
          />
        </Pressable>
      ) : busy ? (
        <View style={s.placeholder}>
          <ActivityIndicator
            color={colors.accent}
            accessibilityLabel={localize("加载图片", "Load image")}
          />
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={localize("重新加载图片", "Reload image")}
          onPress={() => void refresh()}
          style={s.placeholder}
        >
          <Ionicons name="image-outline" size={24} color={colors.muted} />
          <Text style={s.error}>{error || localize("点击加载图片", "Tap to load image")}</Text>
        </Pressable>
      )}
      {open && (
        <NavigationModal
          visible
          transparent
          animationType="fade"
          onRequestClose={() => {
            setOpen(false);
            setLarge("");
            largeRead.current?.abort();
            largeRead.current = undefined;
            setLargeBusy(false);
          }}
        >
          <View style={s.modal} accessibilityViewIsModal>
            <View style={s.header}>
              <Text numberOfLines={1} style={s.title}>
                {name}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={localize("关闭图片预览", "Close image preview")}
                onPress={() => {
                  setOpen(false);
                  setLarge("");
                  largeRead.current?.abort();
                  largeRead.current = undefined;
                  setLargeBusy(false);
                }}
                style={s.close}
              >
                <Ionicons name="close" size={24} color={colors.text} />
              </Pressable>
            </View>
            {!!error && (
              <Pressable accessibilityRole="button" onPress={() => void preview()}>
                <Text style={s.error}>
                  {error} {localize("· 重试", "· Retry")}
                </Text>
              </Pressable>
            )}
            <View style={{ flex: 1 }}>
              <ScrollView
                contentContainerStyle={s.imageBody}
                maximumZoomScale={4}
                minimumZoomScale={1}
                centerContent
              >
                <Image
                  source={{ uri: large || thumbnail }}
                  accessibilityLabel={localize("大图：{1}", "Full-size image: {1}", name)}
                  resizeMode="contain"
                  style={s.large}
                  onError={() => {
                    messageImageCache.invalidate({ ...scope, thumbnail: false });
                    setLarge("");
                    setError(
                      localize("图片显示失败，请重试", "Could not show the image. Try again."),
                    );
                  }}
                />
              </ScrollView>
              {largeBusy && (
                <View pointerEvents="none" style={filePreviewStyles.loading}>
                  <ActivityIndicator
                    accessibilityLabel={localize("加载大图", "Load full-size image")}
                    color={colors.accent}
                  />
                </View>
              )}
            </View>
          </View>
        </NavigationModal>
      )}
    </View>
  );
}
const useStyles = createThemedStyles(({ colors }) => ({
  root: { marginVertical: 8, alignSelf: "flex-start", maxWidth: "100%" },
  thumbnail: { width: 148, height: 104, borderRadius: 10, backgroundColor: colors.rail },
  placeholder: {
    width: 148,
    minHeight: 104,
    justifyContent: "center",
    alignItems: "center",
    gap: 8,
    backgroundColor: colors.rail,
    borderRadius: 10,
    padding: 8,
  },
  error: { fontSize: 12, color: colors.secondary, textAlign: "center", padding: 8 },
  modal: { flex: 1, backgroundColor: colors.surface, paddingTop: 40, paddingBottom: 24 },
  header: { flexDirection: "row", alignItems: "center", paddingHorizontal: 16, gap: 12 },
  title: { flex: 1, color: colors.text, fontSize: 15 },
  close: { minWidth: 48, minHeight: 48, alignItems: "center", justifyContent: "center" },
  imageBody: { flexGrow: 1, justifyContent: "center", alignItems: "center" },
  large: { width: "100%", height: 540 },
}));
