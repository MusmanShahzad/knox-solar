package com.knoxsolar.app;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(PushPlugin.class);
        registerPlugin(WidgetPlugin.class);
        registerPlugin(PlugPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
